import {
  virtualDefinitionSchema,
  virtualTopicSchema,
  VirtualReadError,
  type VirtualDefinition,
} from "@uns-kit/core/runtime/virtual-attributes.js";
import {
  virtualRequest,
  virtualProductRequest,
  validateVirtualResult,
  type VirtualRow,
  type VirtualSample,
} from "@uns-kit/core/runtime/virtual-read.js";
import type { IUnsTable } from "@uns-kit/core/uns/uns-interfaces.js";
import { HttpError, type TimeRange } from "./catchall-helpers.js";

type Owner = {
  controllerBase: string;
  controllerName: string;
  version: string;
  instanceId: string;
  launchId: string;
};
type Source =
  | { state: "unavailable" | "conflict" | "forbidden" }
  | { state: "available"; definition: VirtualDefinition };
export type WindowOptions = {
  range: TimeRange;
  limit: number;
  aggregate: string;
  bucketMs: number | null;
  maxPoints: number | null;
  column: string | null;
  envelope: boolean;
  incompatible: boolean;
};
const key = (topic: string) => topic.replace(/^\/+|\/+$/g, "");
const invalid = () => new HttpError(502, "Invalid virtual source response.");
function requireDefinition(source: Source) {
  switch (source.state) {
    case "available":
      return source.definition;
    case "unavailable":
      throw new HttpError(503, "Virtual provider is unavailable.");
    case "conflict":
      throw new HttpError(409, "Conflicting sources for this attribute.");
    case "forbidden":
      throw new HttpError(403, "Virtual read denied.");
  }
}

async function boundedJson(response: Response, limit: number) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(
      [400, 401, 403, 409, 413, 422, 502, 504].includes(response.status)
        ? response.status
        : 503,
      "Virtual source request failed (" + response.status + ").",
    );
  }
  if (!response.body) throw invalid();
  const stream = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await stream.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) {
        await stream.cancel();
        throw new HttpError(413, "Virtual response exceeds allowed size.");
      }
      chunks.push(part.value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw invalid();
    }
  } finally {
    stream.releaseLock();
  }
}

// Only the route-owning Controller can receive the caller and workload tokens.
// The provider receives a separate single-use grant. No cross-request caching.
export class VirtualReader {
  static forLaunch(
    protocol: string | undefined,
    owner: Owner | undefined,
    token: () => Promise<string | undefined>,
    maxBytes: number,
  ) {
    // PM2 can retain a previous opt-in when an older Controller relaunches the reader.
    return owner && protocol === `1:${owner.launchId}`
      ? new VirtualReader(owner, token, maxBytes)
      : undefined;
  }

  constructor(
    private readonly owner: Owner,
    private readonly token: () => Promise<string | undefined>,
    private readonly maxBytes: number,
    private readonly send: typeof fetch = fetch,
  ) {}
  private async post(
    path: "resolve" | "read" | "products",
    input: object,
    bearer: string,
    signal: AbortSignal,
    timeoutMs: number,
    maxBytes: number,
    started?: () => void,
  ) {
    const { controllerName, version, instanceId, launchId, controllerBase } =
      this.owner;
    const reader = {
      controllerName,
      version: version.startsWith("v") ? version : "v" + version,
      instanceId,
      launchId,
      rttNode: "uns-api-global",
    };
    const deadline = AbortSignal.timeout(timeoutMs);
    const cancel = AbortSignal.any([signal, deadline]);
    try {
      const token = await this.token();
      if (!token || !bearer)
        throw new HttpError(401, "Virtual read requires authenticated access.");
      cancel.throwIfAborted();
      started?.();
      const response = await this.send(
        new URL("/api/virtual-attributes/" + path, controllerBase),
        {
          method: "POST",
          redirect: "error",
          signal: cancel,
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + bearer,
            "x-uns-reader": "Bearer " + token,
          },
          body: JSON.stringify({ reader, ...input }),
        },
      );
      return await boundedJson(response, maxBytes);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        deadline.aborted ? 504 : 503,
        "Virtual source did not respond.",
      );
    }
  }
  async productDetails(
    issuer: string,
    productId: string,
    bearer: string,
    signal: AbortSignal,
    productType = "product",
  ) {
    const data = await this.post(
      "products",
      productType === "product" ? { issuer } : { issuer, productType },
      bearer,
      signal,
      4000,
      524288,
    );
    if (
      data?.protocol !== 1 ||
      !Array.isArray(data.definitions) ||
      data.definitions.length > 8
    )
      throw invalid();
    const seen = new Set<string>();
    const definitions = (data.definitions as unknown[]).map((raw) => {
      const parsed = virtualDefinitionSchema.safeParse(raw);
      if (!parsed.success) throw invalid();
      const d = parsed.data;
      if (
        d.operation.shape !== "Table" ||
        d.operation.product?.issuer !== issuer ||
        d.operation.product.productType !== productType ||
        seen.has(d.topic)
      )
        throw invalid();
      seen.add(d.topic);
      return d;
    });
    const sections = [];
    // Bound provider concurrency and isolate outages to the affected section.
    for (const d of definitions) {
      const op = d.operation;
      if (op.shape !== "Table") throw invalid();
      const request = virtualProductRequest(d, {
        issuer,
        productType,
        productId,
      });
      const base = { topic: d.topic, label: op.description };
      try {
        const body = await this.post(
          "read",
          { request },
          bearer,
          signal,
          op.limits.timeoutMs + 1000,
          Math.min(op.limits.maxBytes, this.maxBytes),
        );
        const row = validateVirtualResult(d, request.query, body).rows[0] as
          | IUnsTable
          | undefined;
        if (!row) {
          sections.push({ ...base, status: "missing" });
          continue;
        }
        const fields = Object.entries(op.columns)
          .filter(([name]) => name !== "productId")
          .map(([name, column]) => ({
            label: column.description,
            value: row.columns[name]!.value,
            unit: column.uom,
          }));
        sections.push({ ...base, status: "available", time: row.time, fields });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof HttpError && [401, 403].includes(error.status))
          throw error;
        sections.push({ ...base, status: "unavailable" });
      }
    }
    const result = { source: issuer, productType, productId, sections };
    if (Buffer.byteLength(JSON.stringify(result)) > this.maxBytes)
      throw new HttpError(413, "Product details exceed response limit.");
    return result;
  }

  async resolve(
    topics: string[],
    bearer: string,
    signal: AbortSignal,
    started: () => void = () => {},
  ) {
    const keys = new Set(
      topics.map(key).filter((t) => virtualTopicSchema.safeParse(t).success),
    );
    const result = new Map<string, Source>();
    // Keep requests below the Controller input cap even for long paths.
    const all = [...keys];
    for (let i = 0; i < all.length; i += 200) {
      const slice = all.slice(i, i + 200);
      const data = await this.post(
        "resolve",
        { topics: slice },
        bearer,
        signal,
        4000,
        4194304,
      );
      if (data?.protocol !== 1 || !Array.isArray(data.sources)) throw invalid();
      for (const row of data.sources) {
        if (!row || !slice.includes(row.topic) || result.has(row.topic))
          throw invalid();
        const state = row.state;
        if (state === "available") {
          const parsed = virtualDefinitionSchema.safeParse(row.definition);
          if (!parsed.success || parsed.data.topic !== row.topic)
            throw invalid();
          result.set(row.topic, { state, definition: parsed.data });
        } else if (
          state === "unavailable" ||
          state === "conflict" ||
          state === "forbidden"
        )
          result.set(row.topic, { state });
        else throw invalid();
      }
    }
    let bytes = 0;
    const read = async (definition: VirtualDefinition, input: unknown) => {
      try {
        const request = virtualRequest(definition, input);
        const { timeoutMs, maxBytes } = definition.operation.limits;
        const data = await this.post(
          "read",
          { request },
          bearer,
          signal,
          timeoutMs + 1000,
          Math.min(this.maxBytes, maxBytes),
          started,
        );
        bytes += Buffer.byteLength(JSON.stringify(data));
        if (bytes > this.maxBytes)
          throw new HttpError(413, "Virtual results exceed response limit.");
        return {
          query: request.query,
          ...validateVirtualResult(definition, request.query, data),
        };
      } catch (error) {
        if (error instanceof VirtualReadError)
          throw new HttpError(
            error.status,
            "Virtual read failed (" + error.code + ").",
          );
        throw error;
      }
    };
    return {
      has: (topic: string) => result.has(key(topic)),
      latest: async (topic: string, now: number) => {
        const def = requireDefinition(result.get(key(topic))!);
        const { rows } = await read(def, {
          mode: "latest",
          at: new Date(now).toISOString(),
        });
        const row = rows[0] as VirtualRow | undefined;
        const values = !row
          ? null
          : def.operation.shape === "Table"
            ? tableValues(row as IUnsTable)
            : { value: "value" in row ? row.value : null };
        return {
          topic,
          timestamp: row?.time ?? null,
          values,
          value:
            def.operation.shape === "Data" ? (values?.["value"] ?? null) : null,
          uom:
            def.operation.shape === "Data" ? (def.operation.uom ?? null) : null,
          ageMs: row ? now - Date.parse(row.time) : null,
          dataGroup: null,
          counter: null,
          sql: null,
          source: "virtual" as const,
        };
      },
      range: async (topic: string, o: WindowOptions) => {
        const def = requireDefinition(result.get(key(topic))!);
        if (o.incompatible)
          throw new HttpError(
            400,
            "Unsupported option for virtual attributes.",
          );
        const { from, to, toExclusive } = o.range;
        // Raw exports also address QuestDB at microsecond precision. SDK
        // v1 only accepts milliseconds. Strip redundant zeros only, never
        // round a real fractional boundary into a different export window.
        const sdkBound = (value?: string) =>
          toExclusive ? value?.replace(/(\.\d{3})0+Z$/, "$1Z") : value;
        const interval = {
          from: sdkBound(from),
          to: sdkBound(to),
          ...(toExclusive ? { toExclusive: true } : {}),
        };
        const { rows, query } = await read(
          def,
          o.bucketMs || o.maxPoints
            ? {
                mode: "sample",
                ...interval,
                aggregate: o.aggregate,
                ...(o.column ? { column: o.column } : {}),
                ...(o.bucketMs ? { bucketMs: o.bucketMs } : {}),
                ...(o.maxPoints ? { maxPoints: o.maxPoints } : {}),
                envelope: o.envelope,
              }
            : {
                mode: "range",
                ...interval,
                limit: Math.min(o.limit, def.operation.limits.maxRows),
              },
        );
        const op = def.operation;
        const sample = query.mode === "sample" ? query : null;
        const field = sample?.column;
        const uom =
          op.shape === "Data"
            ? op.uom
            : field
              ? op.columns[field]?.uom
              : undefined;
        const columns = [
          "timestamp",
          ...(sample || op.shape === "Data"
            ? [
                "value",
                ...(field && field !== "value" ? [field] : []),
                ...(uom ? ["uom"] : []),
                ...(sample?.envelope ? ["bucketMin", "bucketMax"] : []),
              ]
            : Object.keys(op.columns)),
        ];
        if (new Set(columns).size !== columns.length)
          throw new HttpError(400, "Ambiguous output column.");
        const data = rows.map((row) => {
          if (!sample && op.shape === "Table") {
            const values = tableValues(row as IUnsTable);
            return [row.time, ...columns.slice(1).map((name) => values[name])];
          }
          const point = row as VirtualSample;
          return [
            point.time,
            point.value,
            ...(field && field !== "value" ? [point.value] : []),
            ...(uom ? [uom] : []),
            ...(sample?.envelope ? [point.min, point.max] : []),
          ];
        });
        return {
          data,
          columns,
          sql: null,
          error: null,
          stats: {
            source: "virtual",
            provider: def.provider,
            from,
            to,
            table: null,
            rowCount: data.length,
            truncated: false,
            ...(toExclusive && query.mode === "range"
              ? {
                  exportWindow: "half-open",
                  limit: query.limit,
                  timeFieldResolved: "timestamp",
                  timeFromColumn: "timestamp",
                }
              : {}),
            ...(sample?.envelope ? { envelope: true } : {}),
            sampling: sample
              ? {
                  mode: "bucketed" as const,
                  transform: "raw" as const,
                  requestedMaxPoints: o.maxPoints,
                  aggregate: sample.aggregate,
                  bucketMs: sample.bucketMs,
                  metricColumn: field ?? "value",
                  unitColumn: uom ? "uom" : null,
                  returnedPoints: data.length,
                }
              : { mode: "raw" as const },
            raw: {
              columns: columns.map((name) => ({
                name,
                ...(!sample && op.shape === "Table" && op.columns[name]?.uom
                  ? { uom: op.columns[name]!.uom }
                  : {}),
                type:
                  name === "timestamp"
                    ? "TIMESTAMP"
                    : !sample && op.shape === "Table"
                      ? op.columns[name]!.type.toUpperCase()
                      : name === "uom" ||
                          (!sample &&
                            op.shape === "Data" &&
                            op.valueType === "string")
                        ? "STRING"
                        : "DOUBLE",
              })),
            },
          },
        };
      },
    };
  }
}
function tableValues(row: IUnsTable) {
  return Object.fromEntries(
    Object.entries(row.columns).map(([name, col]) => [name, col.value]),
  );
}
