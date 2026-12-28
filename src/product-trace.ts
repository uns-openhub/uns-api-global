import { buildProductTrace } from "@uns-kit/core";
import { z } from "zod";
import { HttpError, extractScanRowCount } from "./catchall-helpers.js";

const id = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => v.trim() === v && !/[\x00-\x1f]/.test(v));
const request = z.strictObject({
  source: id,
  details: z.literal(true).optional(),
  topics: z
    .array(
      z
        .string()
        .min(1)
        .max(512)
        .regex(/^[^#+/\s]+(?:\/[^#+/\s]+)+$/),
    )
    .min(1)
    .max(32),
  productIds: z.array(id).min(1).max(128),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
});
export function parseTrace(body: unknown) {
  const result = request.safeParse(body);
  if (
    !result.success ||
    (result.data.details && result.data.productIds.length !== 1) ||
    Date.parse(result.data.from) >= Date.parse(result.data.to)
  )
    throw new HttpError(
      400,
      "Expected source, exact topics, productIds and an increasing ISO time range.",
    );
  return {
    ...result.data,
    topics: [...new Set(result.data.topics)],
    productIds: [...new Set(result.data.productIds)],
  };
}
const fields = [
  "business_event_id",
  "event_revision",
  "time",
  "coil_id",
  "step_no",
  "aggregate_id",
  "batch_id",
  "input_coil_id",
  "lineage_status",
  "expected_input_count",
  "expected_output_count",
];
const tuple = z.tuple([
  id,
  z.int().positive(),
  z.iso.datetime(),
  id,
  z.int().nonnegative(),
  id,
  id.nullable(),
  id.nullable(),
  z.string().nullable(),
  z.int().positive().nullable(),
  z.int().positive().nullable(),
]);
type Row = z.infer<typeof tuple>;
type Scope = ReturnType<typeof parseTrace>;
type ReadOptions = {
  maxLimit: number;
  maxScanRows: number;
  maxResponseBytes: number;
  resolve: (topic: string) => Promise<string[]>;
  columns: (table: string) => Promise<Set<string>>;
  query: (
    sql: string,
  ) => Promise<{ data: unknown[]; raw: Record<string, unknown> }>;
};
const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
export async function readProductTrace(scope: Scope, options: ReadOptions) {
  const rows: unknown[] = [];
  let scanned = 0;
  for (const topic of scope.topics) {
    const tables = await options.resolve(topic);
    if (!tables.length)
      throw new HttpError(409, "Missing production history mapping.");
    for (const name of tables) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name))
        throw new HttpError(409, "Invalid history mapping.");
      const cols = await options.columns(name);
      if (
        ![
          ...fields.slice(0, 9),
          "event_source",
          "event_kind",
          "fullTopic",
          "event_schema",
        ].every((k) => cols.has(k))
      )
        throw new HttpError(409, "Expected a production event table.");
      const select = fields
        .map((k) =>
          cols.has(k) ? '"' + k + '"' : "cast(null as long) as " + k,
        )
        .join(",");
      // Bound the entire authorized window. Filtering a former input before revision
      // selection can resurrect a corrected link and omit siblings of a split.
      const base = `SELECT ${select} FROM "${name}" WHERE "fullTopic"=${literal(topic)} AND "event_source"=${literal(scope.source)} AND "event_kind"='production.step.confirmed' AND "event_schema"=1 AND "time">=${literal(scope.from)} AND "time"<${literal(scope.to)}`;
      // Include siblings of the selected output and all revisions of every
      // candidate. Across retained tables reconcile the full bounded scope.
      const ids = scope.productIds.map(literal).join(",");
      const hit = `case when coil_id in (${ids}) or input_coil_id in (${ids}) then 1 else 0 end`;
      // QuestDB can fail when partitioning on a nullable string. A visit
      // without a batch has only its own event revisions as siblings.
      // This is a candidate filter. projectTrace checks actual batch IDs.
      const group = `select *,max(${hit}) over (partition by aggregate_id,coalesce(batch_id,business_event_id)) as related from (${base})`;
      const candidates = `select ${fields.join(",")} from (select *,max(related) over (partition by business_event_id) as needed from (${group})) where needed=1`;
      const filtered =
        tables.length === 1 && encodeURIComponent(candidates).length < 7000;
      const sql = `${filtered ? candidates : base} LIMIT ${options.maxLimit - rows.length + 1}`;
      const { data, raw } = await options.query(sql);
      scanned += Math.max(extractScanRowCount(raw) ?? 0, data.length);
      if (
        scanned > options.maxScanRows ||
        data.length + rows.length > options.maxLimit
      )
        throw new HttpError(
          413,
          "Trace exceeds history limits. Narrow the time range.",
        );
      for (const row of data) rows.push(row);
    }
  }
  const response = {
    source: scope.source,
    from: scope.from,
    to: scope.to,
    products: projectTrace(scope.source, scope.productIds, rows),
  };
  if (Buffer.byteLength(JSON.stringify(response)) > options.maxResponseBytes)
    throw new HttpError(413, "Trace exceeds response limit.");
  return response;
}

export function projectTrace(
  source: string,
  requested: string[],
  data: unknown[],
) {
  const current = new Map<string, Row>(),
    seen = new Map<string, string>();
  for (const item of data) {
    const parsed = tuple.safeParse(item);
    if (!parsed.success) throw new HttpError(409, "Invalid production event.");
    const row = parsed.data;
    const key = JSON.stringify(row.slice(0, 2)),
      sig = JSON.stringify(row);
    if (seen.has(key) && seen.get(key) !== sig)
      throw new HttpError(409, "Conflicting production revisions.");
    seen.set(key, sig);
    if ((current.get(row[0])?.[1] ?? 0) < row[1]) current.set(row[0], row);
  }
  const ids = new Set<string>(),
    groups = new Map<string, Row[]>();
  const steps = Array.from(current.values(), (r) => {
    const [
      businessId,
      revision,
      time,
      productId,
      sequence,
      assetRef,
      batch,
      input,
      status,
    ] = r;
    ids.add(productId);
    const output = !!(
      batch &&
      input &&
      status === "confirmed" &&
      input !== productId
    );
    const operationId = output
      ? JSON.stringify([assetRef, batch])
      : JSON.stringify([businessId]);
    if (output) {
      ids.add(input!);
      const group = groups.get(operationId) ?? [];
      group.push(r);
      groups.set(operationId, group);
    }
    return {
      event: { source, businessId, revision, occurredAt: new Date(time) },
      productId,
      sequence,
      assetRef,
      operationId,
      role: output ? ("output" as const) : ("visit" as const),
    };
  });
  const manifests: Parameters<typeof buildProductTrace>[2][number][] = [];
  const issues = new Map<
    string,
    {
      assetRef: string;
      batchId: string | null;
      status: string;
      inputs?: number;
      outputs?: number;
      expectedInputs?: number | null;
      expectedOutputs?: number | null;
      missingInputs?: number;
      missingOutputs?: number;
    }[]
  >();
  for (const row of current.values()) {
    if (
      row[8] === "review" ||
      (row[8] === "confirmed" && (!row[6] || !row[7] || row[7] === row[3]))
    ) {
      const warnings = issues.get(row[3]) ?? [];
      warnings.push({ assetRef: row[5], batchId: row[6], status: "review" });
      issues.set(row[3], warnings);
    }
  }
  for (const [operationId, group] of groups) {
    const first = group[0]!,
      expectedInputs = first[9],
      expectedOutputs = first[10];
    const inputs = [...new Set(group.map((r) => r[7]!))],
      outputs = [...new Set(group.map((r) => r[3]))];
    const review =
      !expectedInputs ||
      !expectedOutputs ||
      group.some((r) => r[9] !== expectedInputs || r[10] !== expectedOutputs) ||
      inputs.length !== 1 ||
      outputs.length !== group.length ||
      outputs.length > expectedOutputs;
    if (
      review ||
      inputs.length !== expectedInputs ||
      outputs.length !== expectedOutputs
    ) {
      const issue = {
        assetRef: first[5],
        batchId: first[6],
        status: review ? "review" : "incomplete",
        inputs: inputs.length,
        outputs: outputs.length,
        expectedInputs,
        expectedOutputs,
        ...(review
          ? {}
          : {
              missingInputs: expectedInputs! - inputs.length,
              missingOutputs: expectedOutputs! - outputs.length,
            }),
      };
      for (const p of [...inputs, ...outputs])
        issues.set(p, [...(issues.get(p) ?? []), issue]);
      continue;
    }
    manifests.push({
      operationId,
      status: "confirmed",
      expectedInputs: inputs,
      expectedOutputs: outputs,
      evidenceRef: first[0],
      inputMapping: { productIds: inputs, evidenceRef: first[0] },
    });
  }
  let trace: ReturnType<typeof buildProductTrace>;
  try {
    trace = buildProductTrace(
      [...ids].map((productId) => ({
        productId,
        issuer: source,
        externalId: productId,
        productType: "product",
      })),
      steps,
      manifests,
    );
  } catch {
    throw new HttpError(409, "Conflicting production steps or material cycle.");
  }
  const links = (
    operations: typeof manifests,
    side: "expectedInputs" | "expectedOutputs",
  ) =>
    operations
      .flatMap((op) => {
        const r = groups.get(op.operationId)![0]!;
        return op[side].map((productId) => ({
          productId,
          batchId: r[6],
          assetRef: r[5],
        }));
      })
      .sort((a, b) => a.productId.localeCompare(b.productId));
  return requested.map((productId) => ({
    productId,
    timeline: trace.timeline(productId).map((s) => ({
      sequence: s.sequence,
      assetRef: s.assetRef,
      occurredAt: s.event.occurredAt.toISOString(),
      batchId: current.get(s.event.businessId)![6],
      businessId: s.event.businessId,
      revision: s.event.revision,
    })),
    upstream: links(trace.incoming(productId), "expectedInputs"),
    downstream: links(trace.outgoing(productId), "expectedOutputs"),
    issues: issues.get(productId) ?? [],
  }));
}
