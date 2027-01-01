import {
  traceEventKind,
  traceParticipation,
  buildProductTrace,
} from "@uns-kit/core";
import { z } from "zod";
import { HttpError, extractScanRowCount } from "./catchall-helpers.js";

const id = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => v.trim() === v && !/[\x00-\x1f]/.test(v));
const request = z.strictObject({
  source: id,
  productType: traceParticipation.shape.productType.optional(),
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
const participation = {
  kind: traceEventKind,
  fields: [
    "product_id",
    "step_no",
    "asset_ref",
    "operation_id",
    "product_type",
    "participation",
  ],
  hit: (ids: string) => `product_id in (${ids})`,
  partition: "operation_id",
};
const tuple = z.tuple([
  id,
  z.int().positive(),
  z.iso.datetime(),
  id,
  z.int().nonnegative(),
  id,
  id,
  id,
  traceParticipation.shape.role,
  z.int().positive().nullable(),
  z.int().positive().nullable(),
]);
type Row = z.infer<typeof tuple>;

type Scope = ReturnType<typeof parseTrace>;
const visitColumns = [
  "measurement_topic",
  "measurement_from",
  "measurement_to",
  "measurement_quality",
];
const interval = z
  .object({
    topic: request.shape.topics.element.refine(
      (path) =>
        !/[\x00-\x1f\\?%]/.test(path) &&
        !path.split("/").some((part) => part === "." || part === ".."),
    ),
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    quality: z.enum(["confirmed", "estimated"]),
  })
  .refine(({ from, to }) => {
    const ms = Date.parse(to) - Date.parse(from);
    return ms > 0 && ms <= 31 * 86400000;
  });
type Measurement = z.infer<typeof interval>;
type ReadOptions = {
  canReadMeasurement?: (topic: string) => boolean;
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
// Reconcile across window boundaries without fetching other product data.
const slotKey = z.tuple([
  id,
  z.int().positive(),
  id,
  traceParticipation.shape.role,
]);
type RevisionEvidence = Map<string, Map<number, string | null>>;
type Relation = { table: string; filter: string };

function* revisionQueries(
  { table, filter }: Relation,
  ids: Set<string>,
  scope: Scope,
) {
  if (!ids.size) return;
  // QuestDB evaluates these predicates in order on unindexed history.
  // Reject unrelated keys before inspecting the topic, source and kind.
  const prefix = `SELECT business_event_id,event_revision,operation_id,participation FROM "${table}" WHERE operation_id IN (`;
  const suffix = `) AND ${filter} AND ("time"<${literal(scope.from)} OR "time">=${literal(scope.to)})`;
  // Measure form encoding like the HTTP transport, including escaped quotes
  // and commas. Leave room for boundedRead's LIMIT and the HTTP parameters.
  const length = (sql: string) =>
    new URLSearchParams({ query: sql }).toString().length - "query=".length;
  const budget = 7000 - length(prefix + suffix);
  let chunk: string[] = [];
  let remaining = budget;
  for (const key of ids) {
    const value = literal(key);
    const size = length(value);
    if (size > budget)
      throw new HttpError(413, "Trace revision key exceeds query limit.");
    if (chunk.length && size + 3 > remaining) {
      yield prefix + chunk.join(",") + suffix;
      remaining = budget;
      chunk = [];
    }
    remaining -= size + (chunk.length ? 3 : 0);
    chunk.push(value);
  }
  if (chunk.length) yield prefix + chunk.join(",") + suffix;
}

export async function readProductTrace(scope: Scope, options: ReadOptions) {
  const rows: unknown[] = [];
  // A correction may remove a window. Never reuse evidence from an older
  // revision, another visit to the same asset or a conflicting replica.
  const measurements = new Map<string, Measurement | null>();
  const outside: RevisionEvidence = new Map();
  let scanned = 0;
  let received = 0;
  async function boundedRead(sql: string) {
    const { data, raw } = await options.query(
      `${sql} LIMIT ${options.maxLimit - received + 1}`,
    );
    scanned += Math.max(extractScanRowCount(raw) ?? 0, data.length);
    received += data.length;
    if (scanned > options.maxScanRows || received > options.maxLimit)
      throw new HttpError(
        413,
        "Trace exceeds history limits. Narrow the time range.",
      );
    return data;
  }
  for (const topic of scope.topics) {
    const tables = await options.resolve(topic);
    if (!tables.length)
      throw new HttpError(409, "Missing production history mapping.");
    const relations: Relation[] = [];
    const operationKeys = new Set<string>();
    for (const name of new Set(tables)) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name))
        throw new HttpError(409, "Invalid history mapping.");
      const cols = await options.columns(name);
      const fields = [
        "business_event_id",
        "event_revision",
        "time",
        ...participation.fields,
        "expected_input_count",
        "expected_output_count",
      ];
      if (
        ![
          ...fields.slice(0, -2),
          "event_source",
          "event_kind",
          "fullTopic",
          "event_schema",
        ].every((k) => cols.has(k))
      )
        throw new HttpError(409, "Expected a production participation table.");
      const eventWidth = fields.length;
      const includeWindow =
        !scope.details &&
        options.canReadMeasurement &&
        visitColumns.every((column) => cols.has(column));
      if (includeWindow) fields.push(...visitColumns);
      const select = fields
        .map((k) => (cols.has(k) ? `"${k}"` : `cast(null as long) as ${k}`))
        .join(",");
      // Bound the entire authorized window. Filtering a former input before revision
      // selection can resurrect a corrected link and omit siblings of a split.
      const filter = `"fullTopic"=${literal(topic)} AND "event_source"=${literal(scope.source)} AND "event_kind"=${literal(participation.kind)} AND "event_schema"=1`;
      relations.push({ table: name, filter });
      const bounds = `${filter} AND "time">=${literal(scope.from)} AND "time"<${literal(scope.to)}`;
      const base = `SELECT ${select} FROM "${name}" WHERE ${bounds}`;
      const ids = scope.productIds.map(literal).join(",");
      const hit = participation.hit(ids);
      let candidates = base;
      if (tables.length === 1) {
        // Filter on selective keys first. QuestDB needs SYMBOL on the
        // left of IN (subquery) for archived STRING identifiers.
        // Keep siblings, then all revisions even after a change of operation.
        const operations = `select operation_id from "${name}" where ${hit} and ${bounds}`;
        const events = `select business_event_id from "${name}" where cast(operation_id as symbol) in (${operations}) and ${bounds}`;
        candidates = `select ${select} from "${name}" where cast(business_event_id as symbol) in (${events}) and ${bounds}`;
        // Fall back to the window query for long requests.
        if (encodeURIComponent(candidates).length >= 7000) {
          const group = `select *,max(case when ${hit} then 1 else 0 end) over (partition by ${participation.partition}) as related from (${base})`;
          candidates = `select ${fields.join(",")} from (select *,max(related) over (partition by business_event_id) as needed from (${group})) where needed=1`;
        }
      }
      const filtered = encodeURIComponent(candidates).length < 7000;
      for (const item of await boundedRead(filtered ? candidates : base)) {
        // Column 6 is the operation ID in the typed projection.
        const key = id.safeParse(Array.isArray(item) ? item[6] : undefined);
        if (!key.success) throw new HttpError(409, "Invalid production event.");
        operationKeys.add(key.data);
        if (
          Array.isArray(item) &&
          options.canReadMeasurement &&
          !scope.details
        ) {
          const slot = JSON.stringify(item.slice(0, 2));
          let evidence: Measurement | null = null;
          if (includeWindow) {
            const [topic, from, to, quality] = item.slice(eventWidth);
            const m = interval.safeParse({ topic, from, to, quality });
            if (m.success && options.canReadMeasurement(m.data.topic))
              evidence = m.data;
          }
          const prior = measurements.get(slot);
          measurements.set(
            slot,
            prior === undefined ||
              JSON.stringify(prior) === JSON.stringify(evidence)
              ? evidence
              : null,
          );
        }
        rows.push(
          includeWindow && Array.isArray(item)
            ? item.slice(0, eventWidth)
            : item,
        );
      }
    }
    for (const relation of relations) {
      for (const sql of revisionQueries(relation, operationKeys, scope)) {
        for (const item of await boundedRead(sql)) {
          const key = slotKey.safeParse(item);
          if (!key.success || !operationKeys.has(key.data[2]))
            throw new HttpError(409, "Invalid revision evidence.");
          const [event, rev, operation, role] = key.data;
          const active = role === "planned" ? null : (operation ?? null);
          const evidence =
            outside.get(event) ?? new Map<number, string | null>();
          if (evidence.has(rev) && evidence.get(rev) !== active)
            throw new HttpError(409, "Conflicting production revisions.");
          evidence.set(rev, active);
          outside.set(event, evidence);
        }
      }
    }
  }
  const response = {
    source: scope.source,
    from: scope.from,
    to: scope.to,
    products: projectTrace(
      scope.source,
      scope.productIds,
      rows,
      scope.productType,
      outside,
      measurements,
    ),
  };
  if (Buffer.byteLength(JSON.stringify(response)) > options.maxResponseBytes)
    throw new HttpError(413, "Trace exceeds response limit.");
  return response;
}

export function projectTrace(
  source: string,
  requested: string[],
  data: unknown[],
  productType?: string,
  outside: RevisionEvidence = new Map(),
  measurements: ReadonlyMap<string, Measurement | null> = new Map(),
) {
  const current = new Map<string, Row>(),
    seen = new Map<string, string>();
  for (const item of data) {
    const parsed = tuple.safeParse(item);
    if (!parsed.success) throw new HttpError(409, "Invalid production event.");
    const row = parsed.data;
    const key = JSON.stringify(row.slice(0, 2)),
      sig = JSON.stringify(row);
    if (
      outside.get(row[0])?.has(row[1]) ||
      (seen.has(key) && seen.get(key) !== sig)
    )
      throw new HttpError(409, "Conflicting production revisions.");
    seen.set(key, sig);
    if ((current.get(row[0])?.[1] ?? 0) < row[1]) current.set(row[0], row);
  }

  // Only current, physical slots can dispute a transformation. Older
  // revisions and plans must not keep an already corrected operation blocked.
  const disputed = new Set<string>();
  for (const [event, revisions] of outside) {
    const latest = Math.max(...revisions.keys());
    if ((current.get(event)?.[1] ?? 0) > latest) continue;
    current.delete(event);
    const operation = revisions.get(latest);
    if (operation) disputed.add(operation);
  }

  // The SDK treats visits as independent steps. Detect an operation ID
  // reused for a visit before splitting those steps from transformations.
  const contexts = new Map<
    string,
    { asset: string; time: string; visit: boolean }
  >();
  for (const row of current.values()) {
    const [, , occurredAt, , , asset, operation, , role] = row;
    if (!operation || role === "planned") continue;
    // Keep sub-millisecond precision but ignore trailing fractional zeros.
    const time = occurredAt
      .replace(/(\.\d*?[1-9])0+Z$/, "$1Z")
      .replace(/\.0+Z$/, "Z");
    const prior = contexts.get(operation);
    if (
      prior &&
      (prior.asset !== asset ||
        prior.time !== time ||
        prior.visit ||
        role === "visit")
    )
      disputed.add(operation);
    else contexts.set(operation, { asset, time, visit: role === "visit" });
  }

  type Identity = { productId: string; productType: string };
  const known = new Map<string, Identity>();
  const identify = (productType: string, productId: string) => {
    const key = JSON.stringify([productType, productId]);
    known.set(key, { productId, productType });
    return key;
  };
  const expose = ({
    productId,
    productType,
  }: Identity): { productId: string; productType?: string } =>
    productType === "product" ? { productId } : { productId, productType };
  type Issue = {
    assetRef: string;
    batchId: string | null;
    status: string;
    inputs?: number;
    outputs?: number;
    expectedInputs?: number | null;
    expectedOutputs?: number | null;
    missingInputs?: number;
    missingOutputs?: number;
  };
  const issues = new Map<string, Issue[]>();
  function warn(id: string, issue: Issue) {
    const list = issues.get(id) ?? [];
    list.push(issue);
    issues.set(id, list);
  }
  const steps: Parameters<typeof buildProductTrace>[1][number][] = [];
  const manifests: Parameters<typeof buildProductTrace>[2][number][] = [];
  const groups = new Map<
    string,
    {
      assetRef: string;
      batchId: string;
      evidenceRef: string;
      inputs: string[];
      outputs: string[];
      expectedInputs: number | null;
      expectedOutputs: number | null;
      review: boolean;
    }
  >();
  for (const row of current.values()) {
    const [
      businessId,
      revision,
      time,
      external,
      sequence,
      assetRef,
      batch,
      productTypeValue,
      participationRole,
      expectedInputs,
      expectedOutputs,
    ] = row;
    const parsed = traceParticipation.safeParse({
      assetRef,
      operationId: batch,
      productType: productTypeValue,
      productId: external,
      sequence,
      role: participationRole,
      expectedInputs: expectedInputs ?? undefined,
      expectedOutputs: expectedOutputs ?? undefined,
    });
    if (!parsed.success)
      throw new HttpError(409, "Invalid trace participation.");
    const { role, productType: type } = parsed.data;
    // Keep plans in the archive but never present them as physical evidence.
    if (role === "planned") continue;
    const productId = identify(type, external);
    const disputedSlot = disputed.has(batch);
    const operationId =
      role === "visit" || disputedSlot
        ? JSON.stringify([businessId])
        : JSON.stringify([batch, "participation", source]);
    steps.push({
      event: { source, businessId, revision, occurredAt: new Date(time) },
      sequence,
      productId,
      assetRef,
      operationId,
      role,
    });
    if (disputedSlot)
      warn(productId, { assetRef, batchId: batch, status: "review" });
    if (role === "visit" || disputedSlot) continue;
    const group = groups.get(operationId) ?? {
      assetRef,
      batchId: batch,
      evidenceRef: businessId,
      inputs: [] as string[],
      outputs: [] as string[],
      expectedInputs,
      expectedOutputs,
      review: false,
    };
    group.review ||=
      expectedInputs !== group.expectedInputs ||
      expectedOutputs !== group.expectedOutputs ||
      assetRef !== group.assetRef;
    (role === "input" ? group.inputs : group.outputs).push(productId);
    groups.set(operationId, group);
  }
  for (const [operationId, g] of groups) {
    const { assetRef, batchId, evidenceRef, expectedInputs, expectedOutputs } =
      g;
    const inputs = [...new Set(g.inputs)],
      outputs = [...new Set(g.outputs)];
    const review =
      g.review ||
      !expectedInputs ||
      !expectedOutputs ||
      inputs.length !== g.inputs.length ||
      outputs.length !== g.outputs.length ||
      inputs.length > expectedInputs ||
      outputs.length > expectedOutputs;
    if (
      review ||
      inputs.length !== expectedInputs ||
      outputs.length !== expectedOutputs
    ) {
      const issue = {
        assetRef,
        batchId,
        status: review ? "review" : "incomplete",
        inputs: inputs.length,
        outputs: outputs.length,
        expectedInputs,
        expectedOutputs,
        ...(!review
          ? {
              missingInputs: expectedInputs! - inputs.length,
              missingOutputs: expectedOutputs! - outputs.length,
            }
          : {}),
      };
      for (const id of [...inputs, ...outputs]) warn(id, issue);
      continue;
    }
    manifests.push({
      operationId,
      status: "confirmed",
      expectedInputs: inputs,
      expectedOutputs: outputs,
      evidenceRef,
    });
  }
  let trace: ReturnType<typeof buildProductTrace>;
  try {
    trace = buildProductTrace(
      [...known].map(([productId, p]) => ({
        productId,
        issuer: source,
        externalId: p.productId,
        productType: p.productType,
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
        const { batchId, assetRef } = groups.get(op.operationId)!;
        return op[side].map((id) => ({
          ...expose(known.get(id)!),
          batchId,
          assetRef,
        }));
      })
      .sort((a, b) => a.productId.localeCompare(b.productId));
  function visitLink(event: string, revision: number) {
    const measurement = measurements.get(JSON.stringify([event, revision]));
    return measurement && !disputed.has(current.get(event)![6])
      ? { measurement }
      : {};
  }
  return requested.flatMap((productId) => {
    const matches = productType
      ? [{ productId, productType }]
      : [...known.values()].filter((p) => p.productId === productId);
    if (!matches.length) matches.push({ productId, productType: "product" });
    return matches.map((p) => {
      const key = JSON.stringify([p.productType, p.productId]);
      return {
        ...expose(p),
        timeline: trace
          .timeline(key)
          .filter((s) => s.role !== "input")
          .map((s) => ({
            sequence: s.sequence,
            assetRef: s.assetRef,
            occurredAt: s.event.occurredAt.toISOString(),
            batchId: current.get(s.event.businessId)![6],
            businessId: s.event.businessId,
            revision: s.event.revision,
            ...visitLink(s.event.businessId, s.event.revision),
          })),
        upstream: links(trace.incoming(key), "expectedInputs"),
        downstream: links(trace.outgoing(key), "expectedOutputs"),
        issues: issues.get(key) ?? [],
      };
    });
  });
}
