import test from "node:test";
import assert from "node:assert/strict";
import {
  parseTrace,
  projectTrace as projectRows,
  readProductTrace,
} from "../src/product-trace.js";

const projectTrace = (source: string, ids: string[], rows: unknown[]) =>
  projectRows(source, ids, rows);
const time = "2026-01-01T10:00:00.000000Z";
const visit = (n: number, asset: string) => [
  "v" + n,
  1,
  time,
  "0001",
  n,
  asset,
  "visit" + n,
  "product",
  "visit",
  null,
  null,
];
const split = Array.from({ length: 16 }, (_, n) => [
  "e" + n,
  1,
  time,
  "C" + n,
  1,
  "cut",
  "B",
  "product",
  "output",
  1,
  16,
]);
split.push([
  "parent",
  1,
  time,
  "0001",
  4,
  "cut",
  "B",
  "product",
  "input",
  1,
  16,
]);
const scope = parseTrace({
  source: "mes",
  from: time,
  to: "2026-01-02T00:00:00Z",
  topics: ["enterprise/site/area/line/production/main/trace-step"],
  productIds: ["0001"],
});
test("repeat visits stay ordered by source step, split is reversible and replay is idempotent", () => {
  const rows = [
    visit(3, "mill"),
    visit(1, "mill"),
    visit(2, "wash"),
    ...split,
    ...split,
  ];
  const [parent, child] = projectTrace("mes", ["0001", "C1"], rows);
  assert.deepEqual(
    parent.timeline.map((s) => s.assetRef),
    ["mill", "wash", "mill"],
  );
  assert.equal(parent.downstream.length, 16);
  assert.deepEqual(child.upstream, [
    { productId: "0001", batchId: "B", assetRef: "cut" },
  ]);
  assert.deepEqual(parent.issues, []);
});
test("partial or invalid operations do not assert ancestry", () => {
  const [parent, child] = projectTrace("mes", ["0001", "C1"], split.slice(1));
  assert.deepEqual(parent.downstream, []);
  assert.deepEqual(child.upstream, []);
  assert.equal(child.timeline.length, 1);
  assert.deepEqual(parent.issues, [
    {
      assetRef: "cut",
      batchId: "B",
      status: "incomplete",
      inputs: 1,
      outputs: 15,
      expectedInputs: 1,
      expectedOutputs: 16,
      missingInputs: 0,
      missingOutputs: 1,
    },
  ]);
  const old = split.map((r) => [...r.slice(0, 9), null, null]);
  assert.throws(() => projectTrace("mes", ["0001"], old), /Invalid/);
});
test("a later correction supersedes the former parent before projection", () => {
  const original = [...split[16]];
  original[10] = 1;
  const corrected = [...original];
  corrected[1] = 2;
  corrected[3] = "0002";
  const [prior, current, child] = projectTrace(
    "mes",
    ["0001", "0002", "C0"],
    [corrected, original, [...split[0].slice(0, 10), 1]],
  );
  assert.equal(prior.downstream.length, 0);
  assert.equal(current.downstream.length, 1);
  assert.equal(child.upstream[0].productId, "0002");
  corrected[1] = 1;
  assert.throws(
    () => projectTrace("mes", [], [original, corrected]),
    /Conflicting/,
  );
});
test("reject wildcards, table overrides, invalid windows and unsafe mappings", async () => {
  for (const patch of [
    { topics: ["enterprise/#"] },
    { table: "other" },
    { from: scope.to },
    { productIds: [1] },
  ])
    assert.throws(() => parseTrace({ ...scope, ...patch }));
  await assert.rejects(
    readProductTrace(scope, {
      maxLimit: 10,
      maxScanRows: 100,
      maxResponseBytes: 2048,
      resolve: async () => ["bad name"],
      columns: async () => assert.fail(),
      query: async () => assert.fail(),
    }),
    /Invalid history mapping/,
  );
});
function archiveOptions() {
  return {
    maxLimit: 30,
    maxScanRows: 40,
    maxResponseBytes: 4096,
    resolve: async () => ["archive"],
    columns: async () =>
      new Set(
        "event_schema event_kind event_source fullTopic business_event_id event_revision time product_id step_no asset_ref operation_id product_type participation expected_input_count expected_output_count".split(
          " ",
        ),
      ),
    query: async (sql: string) => {
      assert.ok(sql.includes('"fullTopic"=\'' + scope.topics[0] + "'"));
      assert.ok(sql.includes("\"event_source\"='mes'"));
      if (sql.startsWith("SELECT business_event_id,event_revision,"))
        return { data: [], raw: {} };
      return { data: split, raw: { count: 17 } };
    },
  };
}
test("distinct operation keys select visits and keep repeat visits separate", async () => {
  const result = await readProductTrace(scope, {
    ...archiveOptions(),
    query: async (sql) => {
      if (sql.startsWith("SELECT business_event_id,event_revision,"))
        return { data: [], raw: {} };
      assert.match(sql, /cast\(operation_id as symbol\)/i);
      return { data: [visit(2, "mill"), visit(1, "mill")], raw: { count: 2 } };
    },
  });
  assert.deepEqual(
    result.products[0].timeline.map((s) => s.sequence),
    [1, 2],
  );
  assert.deepEqual(result.products[0].downstream, []);
});
test("limits fail closed rather than returning a partial graph", async () => {
  const options = archiveOptions();
  for (const limits of [
    { maxScanRows: 15 },
    { maxLimit: 15 },
    { maxResponseBytes: 16 },
  ])
    await assert.rejects(readProductTrace(scope, { ...options, ...limits }), {
      status: 413,
    });
});

test("current details require exactly one product and no caller-selected provider", () => {
  const request = { ...scope, details: true, productIds: ["0001"] };
  assert.deepEqual(parseTrace(request), request);
  assert.throws(() => parseTrace({ ...request, productIds: ["0001", "0002"] }));
  assert.throws(() => parseTrace({ ...request, issuer: "another" }));
});

test("typed assembly, replay, plan, missing input and correction", async () => {
  const part = (type: string, product: string, role: string) => [
    type,
    1,
    time,
    product,
    1,
    "bench",
    "op-1",
    type,
    role,
    role === "planned" ? null : 2,
    role === "planned" ? null : 1,
  ];
  const motor = part("motor", "001", "input"),
    housing = part("housing", "001", "input"),
    output = part("pump", "008", "output"),
    plan = part("planned", "009", "planned");
  const read = (data: unknown[][], productType?: string) =>
    readProductTrace(
      { ...scope, productIds: ["001", "008", "009"], productType },
      {
        ...archiveOptions(),
        columns: async () =>
          new Set(
            "event_schema event_kind event_source fullTopic business_event_id event_revision time product_id step_no asset_ref operation_id product_type participation expected_input_count expected_output_count".split(
              " ",
            ),
          ),
        query: async (sql) => {
          assert.match(sql, /production.participation/);
          if (sql.startsWith("SELECT business_event_id,event_revision,")) {
            assert.match(
              sql,
              /WHERE operation_id IN \('op-1'\) AND "fullTopic"=/,
            );
            assert.doesNotMatch(sql, /product_id|asset_ref/);
            return { data: [], raw: {} };
          }
          assert.match(sql, /select operation_id from .* where product_id in/);
          assert.match(sql, /cast\(business_event_id as symbol\) in/);
          assert.doesNotMatch(sql, /partition by/i);
          for (const field of [
            "fullTopic",
            "event_source",
            "event_kind",
            "event_schema",
          ]) {
            assert.equal(sql.split('"' + field + '"=').length - 1, 3);
          }
          assert.equal(sql.split('"time">=').length - 1, 3);
          assert.equal(sql.split('"time"<').length - 1, 3);
          assert.doesNotMatch(sql, /coil|aggregate_id/);
          return { data, raw: {} };
        },
      },
    );
  const all = [motor, housing, output, plan, motor];
  const { products } = await read(all);
  assert.deepEqual(
    products.map((p) => p.productId),
    ["001", "001", "008", "009"],
  );
  assert.deepEqual(
    products[2].upstream.map((p) => p.productType),
    ["motor", "housing"],
  );
  for (const p of products.slice(0, 2))
    assert.equal(p.downstream[0].productId, "008");
  assert.equal(products[3].timeline.length, 0);
  assert.equal(products[3].upstream.length, 0);
  assert.equal((await read(all, "motor")).products[0].downstream.length, 1);
  const partial = (await read([housing, output, plan])).products[1];
  assert.equal(partial.upstream.length, 0);
  assert.equal(partial.issues[0].missingInputs, 1);
  const fixed = [...motor];
  fixed[1] = 2;
  fixed[3] = "002";
  const corrected = (await read([...all, fixed])).products;
  assert.equal(corrected[0].productType, "housing");
  assert.deepEqual(
    corrected[1].upstream.map((p) => p.productId),
    ["001", "002"],
  );
  fixed[1] = 1;
  await assert.rejects(read([...all, fixed]), /Conflicting/);
});

test("later revisions across retained tables remove only obsolete steps and links", async () => {
  const options = archiveOptions();
  const first = [...split[0]];
  first[10] = 1;
  const run = (keys: unknown[][], limits = {}) =>
    readProductTrace(scope, {
      ...options,
      ...limits,
      resolve: async () => ["history", "current"],
      query: async (sql) => {
        assert.ok(sql.includes('"fullTopic"=\'' + scope.topics[0] + "'"));
        assert.ok(sql.includes("\"event_source\"='mes'"));
        const outside = sql.startsWith(
          "SELECT business_event_id,event_revision,",
        );
        if (outside) {
          assert.match(sql, /WHERE operation_id IN \('B'\) AND "fullTopic"=/);
          assert.doesNotMatch(sql, /coil_id/);
          return { data: sql.includes('FROM "current"') ? keys : [], raw: {} };
        }
        return {
          data: sql.includes('FROM "history"')
            ? [first, [...split[16].slice(0, 10), 1]]
            : [],
          raw: {},
        };
      },
    });
  assert.equal(
    (await run([["e0", 2, "B", "output"]])).products[0].downstream.length,
    0,
  );
  assert.equal((await run([])).products[0].downstream.length, 1);
  await assert.rejects(run([["e0", 1, "B", "output"]]), { status: 409 });
  await assert.rejects(run([["other", 3, "bad", "output"]]), { status: 409 });
  await assert.rejects(run([["e0", 2, "B", "output"]], { maxScanRows: 1 }), {
    status: 413,
  });
  await assert.rejects(run([["e0", 2, "B", "output"]], { maxLimit: 1 }), {
    status: 413,
  });
});

test("a superseded member of a split leaves partial evidence, not a confirmed relationship", async () => {
  const result = await readProductTrace(scope, {
    ...archiveOptions(),
    query: async (sql) => ({
      data: sql.startsWith("SELECT business_event_id,event_revision,")
        ? [["e9", 2, "B", "output"]]
        : split,
      raw: {},
    }),
  });
  assert.equal(result.products[0].issues[0].status, "review");
  assert.deepEqual(result.products[0].downstream, []);
});

function localTable(prefix: string) {
  const url = new URL("/exec", process.env["HISTORY_TEST_QUESTDB"]!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const name = "trace_" + prefix + "_" + process.pid;
  async function query(sql: string) {
    url.searchParams.set("query", sql);
    const r = await fetch(url);
    const raw = await r.json();
    assert.ok(r.ok, raw.error);
    return { data: raw.dataset, raw };
  }
  return { name, query };
}

test(
  "QuestDB corrects both forward and backward across half-open trace windows",
  {
    skip: !process.env["HISTORY_TEST_QUESTDB"],
  },
  async () => {
    const { name, query } = localTable("rev");
    const topic = scope.topics[0];
    const opt = { ...archiveOptions(), resolve: async () => [name], query };
    const read = (day: number) =>
      readProductTrace(
        {
          ...scope,
          from: `2026-01-0${day}T00:00:00Z`,
          to: `2026-01-0${day + 1}T00:00:00Z`,
          productIds: ["A", "B", "C", "X"],
        },
        opt,
      );
    const add = (
      day: number,
      parent: string,
      revision: number,
      t = topic,
      issuer = "mes",
    ) =>
      query(
        `INSERT INTO ${name} VALUES ('key',${revision},'2026-01-0${day}T00:00:00Z','X',1,'cut','job','product','output',1,1,'${issuer}','production.participation',1,'${t}'),('parent',${revision},'2026-01-0${day}T00:00:00Z','${parent}',1,'cut','job','product','input',1,1,'${issuer}','production.participation',1,'${t}')`,
      );
    await query(
      `CREATE TABLE ${name} (business_event_id STRING,event_revision LONG,time TIMESTAMP,product_id STRING,step_no LONG,asset_ref STRING,operation_id STRING,product_type STRING,participation STRING,expected_input_count LONG,expected_output_count LONG,event_source STRING,event_kind STRING,event_schema LONG,fullTopic SYMBOL) timestamp(time) partition by day bypass wal`,
    );
    try {
      await add(1, "A", 1);
      await add(1, "A", 1);
      await add(2, "A", 9, topic + "/other");
      await add(2, "A", 10, topic, "another");
      assert.equal((await read(1)).products[0].downstream.length, 1);
      await add(2, "B", 2);
      assert.equal((await read(1)).products[0].downstream.length, 0);
      assert.equal((await read(1)).products[3].timeline.length, 0);
      assert.equal((await read(2)).products[3].upstream[0].productId, "B");
      await add(1, "C", 3);
      assert.equal((await read(2)).products[1].downstream.length, 0);
      assert.equal((await read(1)).products[3].upstream[0].productId, "C");
      await add(2, "B", 3);
      await assert.rejects(read(1), { status: 409 });
    } finally {
      await query(`DROP TABLE ${name}`);
    }
  },
);

const participant = (
  slot: string,
  role: "visit" | "input" | "output" | "planned",
  product: string,
  at = time,
  revision = 1,
  operation = "blend",
  asset = "mixer",
) => {
  const count = role === "input" || role === "output" ? 1 : null;
  return [
    slot,
    revision,
    at,
    product,
    1,
    asset,
    operation,
    "lot",
    role,
    count,
    count,
  ];
};
const input = participant("in", "input", "A");
const output = participant("out", "output", "B");
const project = (...rows: ReturnType<typeof participant>[]) =>
  projectRows("factory", ["A", "B", "C", "D"], rows);

test("a time correction must agree across the whole operation before links return", () => {
  const next = "2026-01-01T10:00:00.000001Z";
  const corrected = participant("in", "input", "C", next, 2);
  const [a, b, c] = project(input, output, corrected, corrected);
  assert.deepEqual(a.timeline, []);
  assert.deepEqual(b.upstream, []);
  assert.deepEqual(c.downstream, []);
  for (const product of [b, c]) {
    assert.equal(product.timeline.length, product === b ? 1 : 0);
    assert.deepEqual(product.issues, [
      { assetRef: "mixer", batchId: "blend", status: "review" },
    ]);
  }
  const aligned = project(
    participant("out", "output", "B", next, 2),
    output,
    corrected,
    input,
  );
  assert.equal(aligned[1].upstream[0].productId, "C");
  assert.equal(aligned[2].downstream[0].productId, "B");
  assert.deepEqual(aligned[2].issues, []);
  assert.equal(
    project(input, participant("out", "output", "B", "2026-01-01T10:00:00Z"))[0]
      .downstream.length,
    1,
  );
});

test("standalone visits never share an operation, while plans and superseded revisions do not dispute it", () => {
  const visit = participant("visit", "visit", "C");
  const unrelated = participant("repeat", "visit", "D", time, 1, "blend-2");
  const disputed = project(input, output, visit, unrelated);
  for (const product of disputed.slice(0, 3)) {
    assert.equal(product.timeline.length, product === disputed[0] ? 0 : 1);
    assert.equal(product.issues[0].status, "review");
    assert.deepEqual(product.upstream, []);
    assert.deepEqual(product.downstream, []);
  }
  assert.deepEqual(disputed[3].issues, []);
  assert.equal(
    project(visit, participant("other", "visit", "D"))[3].issues[0].status,
    "review",
  );
  const fixed = project(
    input,
    visit,
    output,
    participant("visit", "planned", "C", time, 2),
  );
  assert.equal(fixed[0].downstream[0].productId, "B");
  assert.deepEqual(fixed[2].timeline, []);
  const differentAsset = project(
    input,
    participant("out", "output", "B", time, 1, "blend", "oven"),
  );
  assert.equal(differentAsset[0].issues[0].status, "review");
  assert.deepEqual(differentAsset[1].upstream, []);
});

test("revision probes split form-encoded keys without losing scope or splitting a literal", async () => {
  const data = Array.from({ length: 42 }, (_, i) => visit(i, "wash"));
  for (const row of data) row[6] = "key'" + row[0] + "č".repeat(90);
  const chunks: string[] = [];
  await readProductTrace(scope, {
    ...archiveOptions(),
    maxLimit: 100,
    maxScanRows: 100,
    maxResponseBytes: 100000,
    query: async (sql) => {
      if (!sql.startsWith("SELECT business_event_id,event_revision,"))
        return { data, raw: {} };
      assert.match(sql, /WHERE operation_id IN .* AND "fullTopic"=/);
      assert.match(
        sql,
        /"event_source"='mes' AND "event_kind"='production.participation' AND "event_schema"=1/,
      );
      assert.ok(
        new URLSearchParams({
          query: sql,
          timings: "true",
          count: "true",
        }).toString().length < 7100,
      );
      chunks.push(sql);
      return { data: [], raw: {} };
    },
  });
  assert.ok(chunks.length > 1);
  for (const row of data)
    assert.equal(
      chunks.join(" ").split(String(row[6]).replaceAll("'", "''")).length,
      2,
    );
});

test(
  "QuestDB reconciles typed slots across windows and isolates other topics, plans and sources",
  { skip: !process.env["HISTORY_TEST_QUESTDB"] },
  async () => {
    const { name, query } = localTable("slots");
    const topic = "enterprise/site/area/line/trace-step";
    const columns =
      "business_event_id STRING,event_revision LONG,time TIMESTAMP,product_id STRING,step_no LONG,asset_ref STRING,operation_id STRING,product_type STRING,participation STRING,expected_input_count LONG,expected_output_count LONG,event_source STRING,event_kind STRING,event_schema LONG,fullTopic SYMBOL";
    const options = {
      ...archiveOptions(),
      resolve: async () => [name],
      query,
      columns: async () =>
        new Set(columns.split(",").map((d) => d.split(" ")[0]!)),
    };
    const read = async (day: number, productId: string) =>
      (
        await readProductTrace(
          {
            ...scope,
            topics: [topic],
            productIds: [productId],
            from: `2026-01-0${day}T00:00:00Z`,
            to: `2026-01-0${day + 1}T00:00:00Z`,
          },
          options,
        )
      ).products[0];
    const add = (
      day: number,
      slot: string,
      role: string,
      productId: string,
      rev = 1,
      t = topic,
      issuer = "mes",
      operation = "make-01",
    ) => {
      const count = role === "visit" || role === "planned" ? "null" : "1";
      return query(
        `INSERT INTO ${name} VALUES ('${slot}',${rev},'2026-01-0${day}T00:00:00Z','${productId}',1,'press','${operation}','unit','${role}',${count},${count},'${issuer}','production.participation',1,'${t}')`,
      );
    };
    await query(
      `CREATE TABLE ${name} (${columns}) timestamp(time) partition by day bypass wal`,
    );
    try {
      // A newer revision moves both the product and operation within
      // the same window. The old visit must not reappear.
      await add(1, "moved", "visit", "old", 1, topic, "mes", "prior");
      await add(1, "moved", "visit", "new", 2, topic, "mes", "next");
      assert.deepEqual((await read(1, "old")).timeline, []);
      assert.equal((await read(1, "new")).timeline[0].revision, 2);
      await add(1, "in", "input", "A");
      await add(1, "out", "output", "B");
      await add(2, "other", "visit", "C", 1, topic + "/other");
      await add(2, "other", "visit", "C", 1, topic, "other");
      await add(2, "reserve", "planned", "C");
      assert.equal((await read(1, "A")).downstream[0].productId, "B");
      await add(2, "reserve", "visit", "C", 2);
      assert.equal((await read(1, "B")).issues[0].status, "review");
      assert.deepEqual((await read(1, "A")).downstream, []);
      assert.deepEqual((await read(1, "B")).upstream, []);
      assert.equal((await read(2, "C")).issues[0].status, "review");
      await add(2, "reserve", "planned", "C", 3);
      assert.equal((await read(1, "A")).downstream.length, 1);
      await add(2, "in", "input", "D", 2);
      assert.deepEqual((await read(1, "A")).timeline, []);
      assert.equal((await read(2, "D")).issues[0].status, "review");
      assert.equal((await read(1, "B")).issues[0].status, "review");
      await add(2, "out", "output", "B", 2);
      assert.equal((await read(2, "D")).downstream[0].productId, "B");
      assert.equal((await read(2, "B")).upstream[0].productId, "D");
      assert.deepEqual((await read(1, "B")).timeline, []);
      await add(1, "in", "input", "A", 2);
      await assert.rejects(read(2, "D"), { status: 409 });
    } finally {
      await query(`DROP TABLE ${name}`);
    }
  },
);

const measurement = "enterprise/site/area/line/drive/main/speed";
const measurementColumns = [
  "measurement_topic",
  "measurement_from",
  "measurement_to",
  "measurement_quality",
];
const start = "2026-01-01T08:30:00Z";
const end = "2026-01-01T09:00:00Z";

test("only the unambiguous, authorized interval of the winning visit revision is linked", async () => {
  const base = archiveOptions();
  const a = visit(4, "mill");
  const valid = [...a, measurement, start, end, "estimated"];
  async function timeline(data: unknown[][], grant = true) {
    return (
      await readProductTrace(scope, {
        ...base,
        columns: async () =>
          new Set([...(await base.columns()), ...measurementColumns]),
        canReadMeasurement: (t) => grant && t === measurement,
        query: async (sql) =>
          sql.startsWith("SELECT business_event_id,event_revision,")
            ? { raw: {}, data: [] }
            : { raw: {}, data },
      })
    ).products[0]!.timeline;
  }
  assert.deepEqual((await timeline([valid, valid]))[0]?.measurement, {
    topic: measurement,
    from: start,
    to: end,
    quality: "estimated",
  });
  for (const rows of [
    [valid, [a[0], 2, ...a.slice(2), null, null, null, null]],
    [valid, [...a, measurement, start, end, "confirmed"]],
    [[...a, measurement, end, start, "confirmed"]],
    [[...a, measurement, start, end, "unknown"]],
    [[...a, measurement, null, end, "estimated"]],
  ]) {
    const result = await timeline(rows);
    assert.equal(result.length, 1);
    assert.equal("measurement" in result[0]!, false);
  }
  assert.equal(
    JSON.stringify(await timeline([valid], false)).includes(measurement),
    false,
  );
});

test(
  "QuestDB keeps separate windows on repeat visits without extra queries",
  { skip: !process.env["HISTORY_TEST_QUESTDB"] },
  async () => {
    const { name, query } = localTable("visits");
    const columns =
      "business_event_id STRING,event_revision LONG,time TIMESTAMP,product_id STRING,step_no LONG,asset_ref STRING,operation_id STRING,product_type STRING,participation STRING,expected_input_count LONG,expected_output_count LONG,event_source STRING,event_kind STRING,event_schema LONG,fullTopic SYMBOL,measurement_topic STRING,measurement_from STRING,measurement_to STRING,measurement_quality STRING";
    await query(
      "CREATE TABLE " +
        name +
        " (" +
        columns +
        ") timestamp(time) partition by day bypass wal",
    );
    try {
      const options = {
        ...archiveOptions(),
        resolve: async () => [name],
        columns: async () =>
          new Set(columns.split(",").map((d) => d.split(" ")[0]!)),
        query,
      };
      const values = [4, 7].map(
        (n) =>
          "('v" +
          n +
          "',1,'" +
          time +
          "','0001'," +
          n +
          ",'mill','op" +
          n +
          "','product','visit',null,null,'mes','production.participation',1,'" +
          scope.topics[0] +
          "','" +
          measurement +
          "','2026-01-01T0" +
          n +
          ":00:00Z','2026-01-01T0" +
          n +
          ":30:00Z','confirmed')",
      );
      await query("INSERT INTO " + name + " VALUES " + values.join(","));
      let count = 0;
      const result = await readProductTrace(scope, {
        ...options,
        canReadMeasurement: (t) => t === measurement,
        query: (sql) => {
          count++;
          return query(sql);
        },
      });
      assert.equal(count, 2);
      assert.deepEqual(
        result.products[0]!.timeline.map((s) => s.measurement?.from),
        ["2026-01-01T04:00:00Z", "2026-01-01T07:00:00Z"],
      );
      assert.ok(
        !JSON.stringify(await readProductTrace(scope, options)).includes(
          measurement,
        ),
      );
    } finally {
      await query("DROP TABLE " + name);
    }
  },
);
