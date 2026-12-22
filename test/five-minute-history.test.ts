import { QueryWorkloadError } from "../src/query-diagnostics.js";
import test from "node:test";
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { type FiveMinuteViewState, checkFiveMinuteViews, combinedFiveMinuteSql, fiveMinutePlan, readBoundedBase, readWithinHistorianBudget, sameFiveMinuteDefinition } from "../src/five-minute-history.js";
import { HistoryReadError, readHistory } from "../src/history-source-diagnostics.js";

const input = { table:"readings", columns:new Set(["topic","fullTopic"]), clock:"time", unit:"uom",
  from:"2026-11-01T00:00:00Z", to:"2026-11-30T23:59:59.999Z", bucketMs:1800000, aggregate:"last" as const,
  pathPredicates:["fullTopic='example'"], envelope:true, outputColumn:null };

test("rolls up complete buckets while preserving the inclusive end at raw precision", () => {
  const plan = fiveMinutePlan(input)!;
  const sql = combinedFiveMinuteSql([plan], new Set(["readings"]));
  assert.match(sql,/23:55:00.000Z/);
  assert.match(sql,/<= '2026-11-30T23:59:59.999Z'/);
  assert.equal(sql.split("fullTopic='example'").length,3);
  assert.match(plan.definition,/time,topic,fullTopic,min/);
  assert.ok(sameFiveMinuteDefinition(plan.definition.toUpperCase(),plan.definition));
  assert.ok(!sameFiveMinuteDefinition(plan.definition.replace("min(","max("),plan.definition));
});
test("rolling windows read both partial edges exactly once and use the view between them", () => {
  const from = "2026-11-01T00:01:00.001Z", to = "2026-12-01T00:01:00.001Z";
  const plan = fiveMinutePlan({...input, from, to, aggregate: "avg"})!;
  const [head, middle, tail] = plan.viewRows.split(" union all ");
  assert.ok(head?.includes(`>= '${from}' and "time" < '2026-11-01T00:05:00.000Z'`));
  assert.ok(middle?.includes(`from "readings_5m"`));
  assert.ok(middle?.includes(`>= '2026-11-01T00:05:00.000Z' and "time" < '2026-12-01T00:00:00.000Z'`));
  assert.ok(tail?.includes(`>= '2026-12-01T00:00:00.000Z' and "time" <= '${to}'`));
  assert.equal(plan.viewRows.split("fullTopic='example'").length, 4);
  assert.match(plan.projection, /sum\(value_sum\).*sum\(value_count\)/);
  assert.equal(combinedFiveMinuteSql([plan], new Set()).includes("readings_5m"), false);
  assert.equal(fiveMinutePlan({...input, to})!.viewRows.split(" union all ").length, 2);
});

test("no complete interior, invalid dates, non-multiple buckets and interval clocks use base history", () => {
  for (const change of [{ from:"2026-11-01T00:00:00.001Z", to:"2026-11-01T00:09:59.999Z" },
    { from:"bad" }, { to:"bad" }, {bucketMs:420000},{clock:"intervalStart"}])
    assert.equal(fiveMinutePlan({...input,...change}),null);
});

test("mixed sources keep both event-time ranges and stable source ordering for Last", () => {
  const first = fiveMinutePlan(input)!;
  const second = fiveMinutePlan({...input,table:"later"})!;
  const sql = combinedFiveMinuteSql([first,second],new Set(["readings"]));
  assert.ok(sql.includes('from "readings_5m"') && sql.includes('from "later"'));
  assert.ok(!sql.includes('from "later_5m"'));
  assert.match(sql,/order by observed,source_name/);
  assert.ok(second.baseRows.includes(input.from) && second.baseRows.includes(input.to));
});


test("rechecks a lagging view and discards a previously ready view that has since fallen behind", async () => {
  const first = fiveMinutePlan(input)!;
  const second = fiveMinutePlan({ ...input, table: "second" })!;
  const calls = new Map<string, number>();
  const states = await checkFiveMinuteViews([first, second], async sql => {
    const plan = sql === first.catalog ? first : second;
    const attempt = (calls.get(plan.table) ?? 0) + 1;
    calls.set(plan.table, attempt);
    const reason = plan === first
      ? attempt === 1 ? "ready" : "wal-lag"
      : attempt === 1 ? "refresh-lag" : "ready";
    return { data: [[plan.definition, reason]] };
  }, new AbortController().signal);
  assert.deepEqual([...states.entries()], [["readings", "wal-lag"], ["second", "ready"]]);
  assert.equal(calls.get("readings"), 3);
});

test("holds the first committed transaction while later writes arrive", async () => {
  const plan = fiveMinutePlan(input)!;
  const rows = [
    ["refresh-lag", 11, 12, 100, 99, 99],  // acknowledged, not yet readable from the base
    ["refresh-lag", 11, 12, 102, 102, 99],
    ["wal-lag", 11, 12, 104, 104, 100],    // the view WAL still has pending work
    ["refresh-lag", 11, 12, 108, 108, 102],
  ];
  const seen: FiveMinuteViewState[] = [];
  const result = await checkFiveMinuteViews([plan], async () => ({ data: [[plan.definition, ...rows.shift()!]] }),
    new AbortController().signal, true, report => seen.push(...report.transitions.map(t => t.state)));
  assert.deepEqual(seen, ["wal-lag", "refresh-lag", "wal-lag", "ready"]);
  assert.equal(result.get(plan.table), "ready");
});

test("recreated view cannot reuse an earlier transaction target", async () => {
  const plan = fiveMinutePlan(input)!;
  const rows = [
    ["refresh-lag", 11, 12, 100, 100, 99],
    ["refresh-lag", 11, 13, 110, 110, 100],
    ["refresh-lag", 11, 13, 120, 120, 110],
  ];
  let count = 0;
  const result = await checkFiveMinuteViews([plan], async () => ({ data: [[plan.definition, ...rows[count++]!]] }),
    new AbortController().signal, true);
  assert.equal(count, 3);
  assert.equal(result.get(plan.table), "ready");
});

test("never waits for an incompatible or missing view", async () => {
  const first = fiveMinutePlan(input)!;
  const second = fiveMinutePlan({ ...input, table: "second" })!;
  let calls = 0;
  const states = await checkFiveMinuteViews([first, second], async sql => {
    calls++;
    return { data: sql === first.catalog ? [[first.definition, "incompatible"]] : [] };
  }, new AbortController().signal);
  assert.deepEqual([...states.entries()], [["readings", "incompatible"], ["second", "missing-metadata"]]);
  assert.equal(calls, 2);
});

test("a bounded fallback fails with a structured database timeout and prevents later dispatch", async () => {
  const budget = AbortSignal.timeout(10);
  let calls = 0;
  const read = () => readHistory(["readings"], "query", () => readWithinHistorianBudget(budget, async () => {
    calls++;
    return delay(1_000, undefined, { signal: budget });
  }));
  const expected = (error: unknown) => error instanceof HistoryReadError && error.status === 503 &&
    error.diagnostic.code === "HISTORY_DATABASE_TIMEOUT";
  await assert.rejects(read(), expected);
  await assert.rejects(read(), expected);
  assert.equal(calls, 1);
});

test("monthly history waits beyond the short-window probes and uses the refreshed view", async () => {
  const plan = fiveMinutePlan(input)!;
  let checks = 0;
  const reports: unknown[] = [];
  const states = await checkFiveMinuteViews([plan], async () => ({
    data: [[plan.definition, ["refresh-lag", "refresh-lag", "wal-lag", "ready"][checks++]]],
  }), new AbortController().signal, true, ({ attempts, elapsedMs, transitions }) => {
    assert.ok(elapsedMs >= transitions.at(-1)!.elapsedMs);
    reports.push({ attempts, transitions: transitions.map(({ table, state, attempt }) => [table, state, attempt]) });
  });
  assert.deepEqual(reports, [{ attempts: 4, transitions: [
    ["readings", "refresh-lag", 1], ["readings", "wal-lag", 3], ["readings", "ready", 4],
  ] }]);
  assert.equal(checks, 4);
  assert.equal(states.get(plan.table), "ready");
});

test("persistent monthly refresh lag identifies the source before raw fallback", async () => {
  const plan = fiveMinutePlan(input)!;
  await assert.rejects(checkFiveMinuteViews([plan], async () => ({
    data: [[plan.definition, "refresh-lag"]],
  }), new AbortController().signal, true), (error: unknown) =>
    error instanceof HistoryReadError && error.status === 503 &&
    error.diagnostic.code === "HISTORY_VIEW_REFRESHING" &&
    error.diagnostic.tables[0] === plan.table);
});

test("monthly catalog admission retries without substituting raw history", async () => {
  const plan = fiveMinutePlan(input)!;
  let checks = 0;
  const states = await checkFiveMinuteViews([plan], async () => {
    if (++checks === 1) throw new QueryWorkloadError("queue-full");
    return { data: [[plan.definition, "ready"]] };
  }, new AbortController().signal, true);
  assert.equal(checks, 2);
  assert.equal(states.get(plan.table), "ready");
});

test("overflow probe skips the aggregate when a matching row exists past the limit", async () => {
  const plan = fiveMinutePlan(input)!;
  const statements: string[] = [];
  const result = await readBoundedBase(plan, 3, async sql => {
    statements.push(sql);
    return { data: [[1]], raw: { count: 1 } };
  });
  assert.equal(result, undefined);
  assert.deepEqual(statements, [`select 1 as overflowRow from (${plan.baseRows}) limit 3,4`]);
});

test("bounded aggregate rechecks the input limit in its own snapshot after a clear probe", async () => {
  const plan = fiveMinutePlan(input)!;
  const raw = { columns: [{ name: "value" }, { name: "boundedInputRows" }], count: 2 };
  async function read(countInLastBucket: number) {
    const statements: string[] = [];
    const result = await readBoundedBase(plan, 3, async sql => {
      statements.push(sql);
      if (statements.length === 1) return { data: [], raw: { count: 0 } };
      return { data: [[8, 2], [12345, countInLastBucket]], raw };
    });
    assert.equal(statements.length, 2);
    assert.ok(statements[1]!.includes(`from (${plan.baseRows} limit 4) group by`));
    return result;
  }
  assert.deepEqual(await read(1), {
    data: [[8], [12345]], raw: { columns: [{ name: "value" }], count: 2 },
  });
  assert.equal(await read(2), undefined);
  await assert.rejects(readBoundedBase(plan, 3, async sql =>
    sql.startsWith("select 1 ") ? { data: [], raw: { count: 0 } } : { data: [[8, 2]], raw }));
});

test("only a verified single-source refresh lag tries base once; overflow resumes view checks", async () => {
  const plan = fiveMinutePlan(input)!;
  const states = ["wal-lag", "refresh-lag", "refresh-lag", "ready"];
  let reads = 0;
  const result = await checkFiveMinuteViews([plan], async () => ({ data: [[plan.definition, states.shift()]] }),
    new AbortController().signal, true, undefined, async () => { reads++; return false; });
  assert.equal(reads, 1);
  assert.equal(result.get(plan.table), "ready");
  const second = fiveMinutePlan({ ...input, table: "later" })!;
  let checks = 0;
  await checkFiveMinuteViews([plan, second], async sql => ({
    data: [[sql === plan.catalog ? plan.definition : second.definition, checks++ < 2 ? "refresh-lag" : "ready"]],
  }), new AbortController().signal, true, undefined, async () => assert.fail("multiple sources cannot use a partial base read"));
});

test("a disappeared view after overflow cannot fall through to unbounded base history", async () => {
  const plan = fiveMinutePlan(input)!;
  let checks = 0;
  await assert.rejects(checkFiveMinuteViews([plan], async () => ({
    data: checks++ ? [] : [[plan.definition, "refresh-lag"]],
  }), new AbortController().signal, false, undefined, async () => false),
  (e: unknown) => e instanceof HistoryReadError && e.diagnostic.code === "HISTORY_VIEW_REFRESHING");
});

for (const monthly of [false, true]) {
  test(`refresh polls alongside the bounded read only with two free slots (monthly=${monthly})`, async () => {
    const plan = fiveMinutePlan(input)!;
    for (const free of [1, 2]) {
      let calls = 0;
      let baseFinished = false;
      let baseSignal: AbortSignal | undefined;
      const states = await checkFiveMinuteViews([plan], async () => {
        if (++calls === 2) assert.equal(baseFinished, free === 1);
        return { data: [[plan.definition, calls === 1 ? "refresh-lag" : "ready"]] };
      }, new AbortController().signal, monthly, undefined, async (_, signal, parallel) => {
        assert.equal(parallel, free === 2);
        baseSignal = signal;
        await delay(parallel ? 5000 : 20, undefined, { signal });
        baseFinished = true;
        return false;
      }, () => free);
      assert.equal(states.get(plan.table), "ready");
      assert.equal(baseSignal?.aborted, true);
      assert.equal(baseFinished, free === 1);
    }
  });
}

test("bounded base can win while a speculative catalog query is in flight", async () => {
  const plan = fiveMinutePlan(input)!;
  let finishBase!: (complete: boolean) => void;
  let checks = 0;
  let pollSignal: AbortSignal | undefined;
  const states = await checkFiveMinuteViews([plan], async (_, signal) => {
    if (++checks === 2) {
      pollSignal = signal;
      finishBase(true);
      await delay(5000, undefined, { signal });
    }
    return { data: [[plan.definition, "refresh-lag"]] };
  }, new AbortController().signal, true, undefined, () =>
    new Promise(resolve => { finishBase = resolve; }), () => 2);
  assert.equal(pollSignal?.aborted, true);
  assert.equal(states.get(plan.table), "refresh-lag");
  assert.equal(checks, 2);
});

test("monthly catalog cadence follows capacity across refresh and WAL phases", async t => {
  let now = 0;
  const waits: number[] = [];
  t.mock.method(performance, "now", () => now);
  const sleep = t.mock.method(timers, "setTimeout", async (ms: number) => {
    waits.push(ms);
    now += ms;
  });
  syncBuiltinESMExports();
  t.after(() => { sleep.mock.restore(); syncBuiltinESMExports(); });

  const plan = fiveMinutePlan(input)!;
  for (const slots of [2, 1]) {
    const phases = ["refreshing", "refresh-lag", "wal-lag", "ready"];
    waits.length = 0;
    let baseRunning = false;
    await checkFiveMinuteViews([plan], async () => ({ data: [[plan.definition, phases.shift()]] }),
      new AbortController().signal, true, undefined, async (_, signal, parallel) => {
        if (parallel) {
          baseRunning = true;
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        }
        return false;
      }, () => slots - Number(baseRunning));
    assert.deepEqual(waits, slots === 2 ? [40, 40, 40] : [75, 115, 225]);
  }
});

test("Avg requires sum and non-null count, other aggregates still accept the original view", async () => {
  for (const aggregate of ["last", "min", "max", "avg"] as const) {
    const plan = fiveMinutePlan({ ...input, aggregate })!;
    for (const [definition, expected] of [
      [plan.definition, "ready"],
      [plan.legacyDefinition, aggregate === "avg" ? "legacy-view-without-average" : "ready"],
      [plan.definition.replace("count(numberValue)", "count()"), "definition-mismatch"],
    ]) {
      const states = await checkFiveMinuteViews([plan], async () => ({ data: [[definition, "ready"]] }), new AbortController().signal);
      assert.equal(states.get(plan.table), expected);
    }
  }
});
