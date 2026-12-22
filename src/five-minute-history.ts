import { QueryWorkloadError } from "./query-diagnostics.js";
import { setTimeout as delay } from "node:timers/promises";
import { HistoryReadError, QuestDbRequestError } from "./history-source-diagnostics.js";
import { escapeLiteral, quoteIdentifier } from "./catchall-helpers.js";

const STEP = 300_000;
type PlanInput = {
  table: string; columns: Set<string>; clock: string; unit: string | null;
  from?: string; to?: string; bucketMs: number; aggregate: "last" | "min" | "max" | "avg";
  pathPredicates: string[]; envelope: boolean; outputColumn: string | null;
};

/** Complete interior buckets come from a verified materialization. Partial first and last
 * intervals use raw rows. Keep the inclusive upper bound at its original precision. */
export function fiveMinutePlan(input: PlanInput) {
  const { table, columns, clock, unit, bucketMs, aggregate, from, to } = input;
  if (!from || !to || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table) ||
      !["time","timestamp"].includes(clock) || !Number.isSafeInteger(bucketMs) || bucketMs % STEP !== 0 ||
      !input.pathPredicates.length) return null;
  const start = Date.parse(from), end = Date.parse(to);
  const first = Math.ceil(start / STEP) * STEP;
  const edge = Math.floor(end / STEP) * STEP;
  if (!Number.isFinite(first) || !Number.isFinite(edge) || edge <= first) return null;

  const name = table + "_5m";
  const dimensions = ["topic","asset","objectType","objectId","attribute","fullTopic"].filter(c => columns.has(c));
  const fields = [clock, ...dimensions, "min(numberValue) lo", "max(numberValue) hi", "last(numberValue) v",
    ...(unit ? [`last(${unit}) unit`] : []), `last(${clock}) observed`];
  const select = (projection: string[]) => `select ${projection.join(",")} from ${table} sample by 5m`;
  const legacyDefinition = select(fields);
  const definition = select([...fields, "sum(cast(numberValue as double)) value_sum", "count(numberValue) value_count"]);
  const weighted = aggregate === "avg";
  const literal = escapeLiteral(name);
  const catalog = `select m.view_sql, case
    when w.suspended or bw.suspended then 'wal-suspended'
    when m.refresh_limit<>0 or v.ttlValue<>0 or b.ttlValue<>0 or b.designatedTimestamp<>${escapeLiteral(clock)} then 'incompatible'
    when m.view_status='refreshing' then 'refreshing'
    when m.view_status='valid' and w.writerTxn<>w.sequencerTxn then 'wal-lag'
    when m.view_status='valid' and m.refresh_base_table_txn=m.base_table_txn
      and m.refresh_base_table_txn>=bw.sequencerTxn and m.refresh_base_table_txn>=0 then 'ready'
    when m.view_status='valid' then 'refresh-lag'
    else 'unavailable'
    end as eligibility, b.id as base_id, v.id as view_id, bw.sequencerTxn as base_committed,
    bw.writerTxn as base_applied, m.refresh_base_table_txn as refreshed
    from materialized_views() m
    join tables() v on m.view_name=v.table_name
    join tables() b on m.base_table_name=b.table_name
    join wal_tables() w on m.view_name=w.name
    join wal_tables() bw on m.base_table_name=bw.name
    where m.view_name=${literal} and m.base_table_name=${escapeLiteral(table)}`;
  const where = input.pathPredicates.join(" AND ");
  const lower = escapeLiteral(new Date(first).toISOString());
  const boundary = escapeLiteral(new Date(edge).toISOString());
  const ts = quoteIdentifier(clock);
  const interior = `select ${ts} as t,lo,hi,v,observed${weighted ? ",value_sum,value_count" : ""}${unit ? ",unit" : ""} from ${quoteIdentifier(name)}
    where ${where} and ${ts} >= ${lower} and ${ts} < ${boundary}`;
  // Each non-null base measurement contributes once, including rows at the upper edge.
  const weights = weighted ? ",cast(numberValue as double) as value_sum,case when numberValue is null then 0L else 1L end as value_count" : "";
  const rawRows = `select ${ts} as t,numberValue as lo,numberValue as hi,numberValue as v,${ts} as observed${weights}${unit ? ", " + quoteIdentifier(unit) + " as unit" : ""}
    from ${quoteIdentifier(table)} where ${where}`;
  const head = first > start ? `${rawRows} and ${ts} >= ${escapeLiteral(from)} and ${ts} < ${lower} union all ` : "";
  const tail = `${rawRows} and ${ts} >= ${boundary} and ${ts} <= ${escapeLiteral(to)}`;
  const baseRows = `${rawRows} and ${ts} >= ${escapeLiteral(from)} and ${ts} <= ${escapeLiteral(to)}`;
  const value = {last:"last(v)", min:"min(lo)", max:"max(hi)", avg:"sum(value_sum)/nullif(sum(value_count),0)"}[aggregate];
  const projections = [`${value} as value`];
  if (input.outputColumn) projections.push(`${value} as ${quoteIdentifier(input.outputColumn)}`);
  if (unit) {
    projections.push("last(unit) as uom");
    if (input.outputColumn) projections.push(`last(unit) as ${quoteIdentifier(input.outputColumn + "_uom")}`);
  }
  if (input.envelope) projections.push("min(lo) as bucketMin","max(hi) as bucketMax");
  const bucket = `timestamp_floor('${bucketMs}T',t)`;
  return { name, table, catalog, definition, legacyDefinition, weighted, baseRows, viewRows: `${head}${interior} union all ${tail}`,
    projection: `${bucket} as timestamp,${projections.join(",")}`, bucket };
}

export type FiveMinutePlan = NonNullable<ReturnType<typeof fiveMinutePlan>>;

export function combinedFiveMinuteSql(plans: FiveMinutePlan[], ready: Set<string>): string {
  const sources = plans.map(p => {
    const rows = ready.has(p.table) ? p.viewRows : p.baseRows;
    return `select *, ${escapeLiteral(p.table)} as source_name from (${rows})`;
  });
  const first = plans[0]!;
  return `select ${first.projection} from (select * from (${sources.join(" union all ")})
    order by observed,source_name) group by ${first.bucket} order by 1`;
}

type HistoryResult = { data: unknown[]; raw: Record<string, unknown> };

/** Skip aggregation if the first row beyond the limit already exists. */
export async function readBoundedBase(plan: FiveMinutePlan, rowLimit: number, query: (sql: string) => Promise<HistoryResult>) {
  const overflow = await query(`select 1 as overflowRow from (${plan.baseRows}) limit ${rowLimit},${rowLimit + 1}`);
  if (overflow.data.length > 0) return undefined;

  // New rows can arrive after the probe. Enforce the limit in the aggregate's own snapshot too.
  const sql = `select ${plan.projection}, count() as boundedInputRows
    from (${plan.baseRows} limit ${rowLimit + 1}) group by ${plan.bucket} order by 1`;
  const result = await query(sql);
  const columns = result.raw["columns"];
  if (!Array.isArray(columns) || columns.at(-1)?.name !== "boundedInputRows" ||
      result.raw["count"] !== result.data.length) throw new QuestDbRequestError("response");
  let matched = 0;
  const data = [];
  for (const row of result.data) {
    if (!Array.isArray(row) || row.length !== columns.length) throw new QuestDbRequestError("response");
    const count = row.at(-1);
    if (!Number.isSafeInteger(count) || count < 1) throw new QuestDbRequestError("response");
    matched += count;
    if (matched > rowLimit) return undefined;
    data.push(row.slice(0, -1));
  }
  return { data, raw: { ...result.raw, columns: columns.slice(0, -1) } };
}

export function sameFiveMinuteDefinition(actual: unknown, expected: string): boolean {
  const normalize = (sql: string) => sql.trim().replace(/\s+/g," ").replace(/\s*([(),])\s*/g,"$1").toLowerCase();
  return typeof actual === "string" && normalize(actual) === normalize(expected);
}

const catalogStates = ["ready", "wal-suspended", "incompatible", "refreshing", "refresh-lag", "wal-lag", "unavailable"] as const;
type CatalogState = typeof catalogStates[number];
export type FiveMinuteViewState = CatalogState | "missing-metadata" | "definition-mismatch" | "legacy-view-without-average" | "queue-busy" | "catalog-error" | "view-read-failed";
const transientStates: ReadonlySet<FiveMinuteViewState> = new Set(["refreshing", "refresh-lag", "wal-lag", "queue-busy"]);
const VIEW_CHECK_BUDGET_MS = 1_000;
const VIEW_RECHECK_DELAY_MS = 200;
const MAX_VIEW_CHECKS = 3;
const MONTHLY_VIEW_CHECK_BUDGET_MS = 5_000;
const MONTHLY_FIRST_RECHECK_MS = 75;
const MONTHLY_MAX_RECHECK_MS = 250;
const REFRESH_LAG_RECHECK_MS = 115;
const PARALLEL_VIEW_RECHECK_MS = 40;
const FAST_RECHECK_WINDOW_MS = 1_500;

interface ViewProbe {
  table: string;
  state: FiveMinuteViewState;
  attempt: number;
  elapsedMs: number;
}
interface ViewReadiness {
  attempts: number;
  elapsedMs: number;
  transitions: ViewProbe[];
}
export const HISTORIAN_RESPONSE_BUDGET_MS = 10_000;

type ViewQuery = (sql: string, signal: AbortSignal) => Promise<{ data: unknown[] }>;

type TransactionTarget = { baseId: number; viewId: number; txn: number };

async function checkView(plan: FiveMinutePlan, query: ViewQuery, signal: AbortSignal, targets: Map<string, TransactionTarget>): Promise<FiveMinuteViewState> {
  try {
    const { data } = await query(plan.catalog, signal);
    const row = data[0];
    if (!Array.isArray(row)) return "missing-metadata";
    if (!sameFiveMinuteDefinition(row[0], plan.definition)) {
      if (!sameFiveMinuteDefinition(row[0], plan.legacyDefinition)) return "definition-mismatch";
      if (plan.weighted) return "legacy-view-without-average";
    }
    const state = catalogStates.find(candidate => candidate === row[1]);
    const [, , baseId, viewId, committed, applied, refreshed] = row;
    if ([baseId, viewId, committed, applied].every(value => Number.isSafeInteger(value) && value >= 0)) {
      let target = targets.get(plan.table);
      if (!target || target.baseId !== baseId || target.viewId !== viewId) {
        // A recreated table or view starts a new transaction history.
        target = { baseId, viewId, txn: committed };
        targets.set(plan.table, target);
      }
      if (state === "refresh-lag") {
        // The raw fallback also needs the writes acknowledged before this request.
        if (applied < target.txn) return "wal-lag";
        if (Number.isSafeInteger(refreshed) && refreshed >= target.txn) return "ready";
      }
    }
    return state ?? "unavailable";
  } catch (error) {
    if (signal.aborted) return "catalog-error";
    if (error instanceof QueryWorkloadError) {
      if (error.code === "queue-full" || error.code === "queue-timeout") return "queue-busy";
      throw error;
    }
    return "catalog-error";
  }
}

/** Briefly wait for a valid view to catch up, without assuming that late rows only affect the newest bucket. */
export async function checkFiveMinuteViews(plans: FiveMinutePlan[], query: ViewQuery, requestSignal: AbortSignal, waitForMonthlyView = false, report?: (readiness: ViewReadiness) => void,
  tryBoundedBase?: (plan: FiveMinutePlan, signal: AbortSignal, parallel: boolean) => Promise<boolean>,
  availableSlots: () => number = () => 1) {
  const started = performance.now();
  const transitions: ViewProbe[] = [];
  const previous = new Map<string, FiveMinuteViewState>();
  let attempts = 0;
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(waitForMonthlyView ? MONTHLY_VIEW_CHECK_BUDGET_MS : VIEW_CHECK_BUDGET_MS);
  const workSignal = AbortSignal.any([requestSignal, stop.signal]);
  const signal = AbortSignal.any([workSignal, deadline]);
  const states = new Map<string, FiveMinuteViewState>(plans.map(plan => [plan.table, "catalog-error"]));
  let lastCheckStarted = started;
  const targets = new Map<string, TransactionTarget>();
  let pending = plans;
  let baseAttempted = false;
  let baseComplete = false;
  let baseTask: Promise<void> | undefined;
  let baseFailure: { error: unknown } | undefined;

  try {
    for (let attempt = 0; (waitForMonthlyView || attempt < MAX_VIEW_CHECKS) && pending.length && !signal.aborted; attempt++) {
      if (attempt > 0) {
        let waitMs = waitForMonthlyView ? Math.min(MONTHLY_MAX_RECHECK_MS, MONTHLY_FIRST_RECHECK_MS * attempt) : VIEW_RECHECK_DELAY_MS;
        const state = states.get(plans[0]!.table);
        const now = performance.now();
        const fastWindow = now - started < FAST_RECHECK_WINDOW_MS;
        const viewCatchingUp = state === "refresh-lag" || state === "refreshing" || state === "wal-lag";
        // An in-flight speculative base read already occupies one of this request's two slots.
        if (waitForMonthlyView && plans.length === 1 && fastWindow && viewCatchingUp &&
            availableSlots() >= (baseTask ? 1 : 2)) {
          waitMs = Math.max(0, PARALLEL_VIEW_RECHECK_MS - (now - lastCheckStarted));
        } else if (baseAttempted && state === "refresh-lag") {
          const interval = fastWindow ? REFRESH_LAG_RECHECK_MS : MONTHLY_MAX_RECHECK_MS;
          // A slow overflow probe has already spent part (or all) of this interval.
          waitMs = Math.max(0, interval - (now - lastCheckStarted));
        }
        try { await delay(waitMs, undefined, { signal }); }
        catch (error) { if (signal.aborted) break; throw error; }
      }
      lastCheckStarted = performance.now();
      if (baseTask && availableSlots() < 1) continue;
      attempts++;
      // Earlier ready answers may have aged while another table caught up.
      for (const plan of pending) {
        if (states.get(plan.table) === "ready") states.set(plan.table, "catalog-error");
      }
      for (const plan of pending) {
        if (signal.aborted) break;
        const state = await checkView(plan, query, signal, targets);
        if (signal.aborted) break;
        states.set(plan.table, state);
        if (report && previous.get(plan.table) !== state) {
          transitions.push({ table: plan.table, state, attempt: attempts, elapsedMs: Math.round(performance.now() - started) });
          previous.set(plan.table, state);
        }
      }
      if (!baseAttempted && !signal.aborted && tryBoundedBase && plans.length === 1 && states.get(plans[0]!.table) === "refresh-lag") {
        baseAttempted = true;
        const parallel = availableSlots() >= 2;
        const baseSignal = waitForMonthlyView ? signal : workSignal;
        const read = tryBoundedBase(plans[0]!, baseSignal, parallel);
        if (parallel) {
          baseTask = read.then(complete => {
            if (complete && !baseSignal.aborted) {
              baseComplete = true;
              stop.abort(); // Wake a sleeping or in-flight catalog check.
            }
          }, error => {
            if (!baseSignal.aborted) {
              baseFailure = { error };
              stop.abort();
            }
          }).finally(() => { baseTask = undefined; });
        } else {
          baseComplete = await read;
          if (baseComplete) break;
        }
      }
      if (![...states.values()].some(state => transientStates.has(state))) break;
      pending = pending.filter(plan => {
        const state = states.get(plan.table)!;
        return state === "ready" || transientStates.has(state);
      });
    }
    // A terminal catalog state can still have a complete, bounded base answer.
    const baseBudget = waitForMonthlyView ? signal : workSignal;
    if (baseTask && !baseBudget.aborted && states.get(plans[0]!.table) !== "ready") await baseTask;
  } catch (error) {
    if (!signal.aborted || !waitForMonthlyView) throw error;
  } finally {
    stop.abort(); // Release speculative work as soon as the other path wins.
  }
  if (baseFailure) throw baseFailure.error;
  report?.({ attempts, elapsedMs: Math.round(performance.now() - started), transitions });
  if (!baseComplete && (waitForMonthlyView || baseAttempted) && !requestSignal.aborted) {
    if ([...states.values()].includes("queue-busy")) throw new QueryWorkloadError("queue-timeout");
    const lagging = [...states].filter(([, state]) => baseAttempted || deadline.aborted ? state !== "ready" : transientStates.has(state)).map(([table]) => table);
    if (lagging.length) throw new HistoryReadError(503, "Five-minute history is refreshing.", {
      code: "HISTORY_VIEW_REFRESHING", scope: "source", phase: "query", tables: lagging,
      action: "Retry when the five-minute view has caught up.",
    });
  }
  return states;
}

export async function readWithinHistorianBudget<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  try {
    signal.throwIfAborted();
    return await read();
  } catch (error) {
    if (signal.aborted) throw new QuestDbRequestError("timeout");
    throw error;
  }
}
