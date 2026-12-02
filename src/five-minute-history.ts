import { escapeLiteral, quoteIdentifier } from "./catchall-helpers.js";

const STEP = 300_000;
type PlanInput = {
  table: string; columns: Set<string>; clock: string; unit: string | null;
  from?: string; to?: string; bucketMs: number; aggregate: "last" | "min" | "max";
  pathPredicates: string[]; envelope: boolean; outputColumn: string | null;
};

/** Complete interior buckets come from a verified materialization. The inclusive
 * upper edge is read from the base to preserve sub-millisecond range semantics. */
export function fiveMinutePlan(input: PlanInput) {
  const { table, columns, clock, unit, bucketMs, aggregate, from, to } = input;
  if (!from || !to || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table) ||
      !["time","timestamp"].includes(clock) || !Number.isSafeInteger(bucketMs) || bucketMs % STEP !== 0 ||
      !input.pathPredicates.length) return null;
  const start = Date.parse(from), end = Date.parse(to), edge = end - end % STEP;
  if (start % STEP || edge <= start || (end % STEP !== 0 && (end + 1) % STEP !== 0)) return null;

  const name = table + "_5m";
  const dimensions = ["topic","asset","objectType","objectId","attribute","fullTopic"].filter(c => columns.has(c));
  const fields = [clock, ...dimensions, "min(numberValue) lo", "max(numberValue) hi", "last(numberValue) v",
    ...(unit ? [`last(${unit}) unit`] : []), `last(${clock}) observed`];
  const definition = `select ${fields.join(",")} from ${table} sample by 5m`;
  const literal = escapeLiteral(name);
  const catalog = `select m.view_sql from materialized_views() m
    join tables() v on m.view_name=v.table_name
    join tables() b on m.base_table_name=b.table_name
    join wal_tables() w on m.view_name=w.name
    where m.view_name=${literal} and m.base_table_name=${escapeLiteral(table)}
    and m.view_status='valid' and m.refresh_limit=0
    and m.refresh_base_table_txn=m.base_table_txn and m.refresh_base_table_txn>=0
    and v.ttlValue=0 and b.ttlValue=0 and b.designatedTimestamp=${escapeLiteral(clock)}
    and not w.suspended and w.writerTxn=w.sequencerTxn`;
  const where = input.pathPredicates.join(" AND ");
  const boundary = escapeLiteral(new Date(edge).toISOString());
  const ts = quoteIdentifier(clock);
  const interior = `select ${ts} as t,lo,hi,v,observed${unit ? ",unit" : ""} from ${quoteIdentifier(name)}
    where ${where} and ${ts} >= ${escapeLiteral(from)} and ${ts} < ${boundary}`;
  const rawRows = `select ${ts} as t,numberValue as lo,numberValue as hi,numberValue as v,${ts} as observed${unit ? ", " + quoteIdentifier(unit) + " as unit" : ""}
    from ${quoteIdentifier(table)} where ${where}`;
  const tail = `${rawRows} and ${ts} >= ${boundary} and ${ts} <= ${escapeLiteral(to)}`;
  const baseRows = `${rawRows} and ${ts} >= ${escapeLiteral(from)} and ${ts} <= ${escapeLiteral(to)}`;
  const value = {last:"last(v)", min:"min(lo)", max:"max(hi)"}[aggregate];
  const projections = [`${value} as value`];
  if (input.outputColumn) projections.push(`${value} as ${quoteIdentifier(input.outputColumn)}`);
  if (unit) {
    projections.push("last(unit) as uom");
    if (input.outputColumn) projections.push(`last(unit) as ${quoteIdentifier(input.outputColumn + "_uom")}`);
  }
  if (input.envelope) projections.push("min(lo) as bucketMin","max(hi) as bucketMax");
  const bucket = `timestamp_floor('${bucketMs}T',t)`;
  return { name, table, catalog, definition, baseRows, viewRows: `${interior} union all ${tail}`,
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

export function sameFiveMinuteDefinition(actual: unknown, expected: string): boolean {
  const normalize = (sql: string) => sql.trim().replace(/\s+/g," ").replace(/\s*([(),])\s*/g,"$1").toLowerCase();
  return typeof actual === "string" && normalize(actual) === normalize(expected);
}
