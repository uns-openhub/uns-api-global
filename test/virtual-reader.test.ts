import test from "node:test";
import assert from "node:assert/strict";
import { bindVirtualAttributes } from "@uns-kit/core/runtime/virtual-attributes.js";
import { VirtualReader, type WindowOptions } from "../src/virtual-reader.js";
import { routeRegistrationEnvironment } from "../src/route-owner-registration.js";

const topic = "example/line/forecast";
const [definition] = bindVirtualAttributes(
  "sample",
  {
    protocol: 1,
    operations: [
      {
        id: "plan",
        description: "Power forecast",
        expectedIntervalMs: 900000,
        shape: "Table",
        reads: { latest: true, range: true, aggregates: ["avg", "min", "max"] },
        limits: {
          maxRows: 100,
          maxBytes: 4000,
          maxRangeMs: 86400000,
          timeoutMs: 1000,
        },
        columns: {
          kw: { description: "Power", type: "double", uom: "kW" },
          stopped: { description: "At rest", type: "boolean" },
        },
      },
    ],
  },
  { protocol: 1, attributes: [{ id: "forecast", operationId: "plan", topic }] },
);
const owner = {
  controllerName: "one",
  controllerBase: "http://localhost:3201",
  version: "4.1.44",
  instanceId: "sample",
  launchId: "sample-launch",
};
test("legacy and unsupported launchers keep ordinary reads without opting into virtual routing", () => {
  const credentials = async () =>
    assert.fail("launch must not fetch a service token");
  const launcher = {
    RTT_NODE: "uns-api-global",
    RTT_INSTANCE_ID: owner.instanceId,
    version: owner.version,
    UNS_ROUTE_CONTROLLER_NAME: owner.controllerName,
    UNS_ROUTE_LAUNCH_ID: owner.launchId,
    UNS_CONTROLLER_HOST: "localhost",
    UNS_CONTROLLER_PORT: "3201",
  };
  const legacy = routeRegistrationEnvironment(launcher);
  const managed = routeRegistrationEnvironment({
    ...launcher,
    UNS_ROUTE_TOKEN_FILE: "/fixture",
  });
  assert.equal(
    VirtualReader.forLaunch("1", legacy, credentials, 5000),
    undefined,
  );
  assert.equal(
    VirtualReader.forLaunch(undefined, managed, credentials, 5000),
    undefined,
  );
  assert.equal(
    VirtualReader.forLaunch("2", managed, credentials, 5000),
    undefined,
  );
  assert.equal(
    VirtualReader.forLaunch("1", managed, credentials, 5000),
    undefined,
  );
  assert.equal(
    VirtualReader.forLaunch("1:old-launch", managed, credentials, 5000),
    undefined,
  );
  assert.ok(
    VirtualReader.forLaunch(
      "1:sample-launch",
      managed,
      credentials,
      5000,
    ) instanceof VirtualReader,
  );
});

const time = "2026-12-15T08:00:00.000Z";
const range: WindowOptions = {
  range: { from: time, to: "2026-12-15T08:29:59.999Z" },
  limit: 50,
  aggregate: "avg",
  bucketMs: null,
  maxPoints: null,
  column: null,
  envelope: false,
  incompatible: false,
};
const row = {
  time,
  columns: {
    kw: { type: "double", value: 0, uom: "kW" },
    stopped: { type: "boolean", value: false },
  },
};
function subject(response: unknown, state = "available", maxBytes = 5000) {
  const calls: string[] = [];
  const reader = new VirtualReader(
    owner,
    async () => "workload",
    maxBytes,
    async (url, options) => {
      assert.equal(new URL(String(url)).origin, owner.controllerBase);
      assert.equal(options?.redirect, "error");
      const headers = new Headers(options?.headers);
      assert.equal(headers.get("authorization"), "Bearer user");
      assert.equal(headers.get("x-uns-reader"), "Bearer workload");
      const data = JSON.parse(String(options?.body));
      assert.equal(data.reader.version, "v4.1.44");
      if (String(url).endsWith("/resolve")) {
        assert.deepEqual(data.topics, [topic, "example/line/power"]);
        return Response.json({
          protocol: 1,
          sources: [{ topic, state, definition }],
        });
      }
      assert.equal(data.request.topic, topic);
      calls.push(data.request.query.mode);
      return Response.json(response);
    },
  );
  const abort = new AbortController();
  return {
    calls,
    abort,
    resolve: () =>
      reader.resolve(
        [topic, topic + "/", "example/line/power"],
        "user",
        abort.signal,
      ),
  };
}
test("resolving a mixed batch fetches no values and keeps stored topics separate", async () => {
  const { calls, resolve } = subject({ complete: true, rows: [row] });
  const sources = await resolve();
  assert.equal(sources.has(topic + "/"), true);
  assert.equal(sources.has("example/line/power"), false);
  assert.deepEqual(calls, []);
  const last = await sources.latest(topic, Date.parse(time));
  assert.deepEqual(last.values, { kw: 0, stopped: false });
  const raw = await sources.range(topic, range);
  assert.deepEqual(raw.data, [[time, 0, false]]);
  assert.deepEqual(
    raw.stats.raw.columns.map((c) => c.type),
    ["TIMESTAMP", "DOUBLE", "BOOLEAN"],
  );
  assert.deepEqual(calls, ["latest", "range"]);
});
test("raw export keeps half-open bounds and Table units without rounding actual microseconds", async () => {
  const { resolve, calls } = subject({ complete: true, rows: [row] });
  const sources = await resolve();
  const bounds = {
    from: "2026-12-15T08:00:00.000000Z",
    to: "2026-12-15T08:59:59.999000Z",
    toExclusive: true,
  };
  const opt = { ...range, range: bounds, limit: 2000, column: "kw" };
  const { data, stats } = await sources.range(topic, opt);
  assert.deepEqual(data, [[time, 0, false]]);
  assert.equal(stats.timeFieldResolved, "timestamp");
  assert.equal(stats.timeFromColumn, "timestamp");
  assert.equal(stats.exportWindow, "half-open");
  assert.equal(stats.from, bounds.from);
  assert.equal(stats.to, bounds.to);
  assert.equal(stats.limit, 100);
  assert.equal(stats.raw.columns.find((c) => c.name === "kw")?.uom, "kW");
  await assert.rejects(
    sources.range(topic, {
      ...opt,
      range: { ...bounds, to: "2026-12-15T08:00:00.000001Z" },
    }),
    { status: 400 },
  );
  assert.deepEqual(calls, ["range"]);
  const edge = await subject({
    complete: true,
    rows: [{ ...row, time: "2026-12-15T08:59:59.999Z" }],
  }).resolve();
  await assert.rejects(edge.range(topic, opt), { status: 502 });
});
test("sampling a numeric Table field keeps its units and envelope", async () => {
  const { resolve, calls } = subject({
    complete: true,
    rows: [{ time, value: 41.25, min: 40, max: 42.5, uom: "kW" }],
  });
  const sources = await resolve();
  const opt = { ...range, bucketMs: 1800000, column: "kw", envelope: true };
  const result = await sources.range(topic, opt);
  assert.equal(result.stats.sampling.mode, "bucketed");
  assert.equal(result.stats.sampling.transform, "raw");
  assert.equal(result.stats.sampling.requestedMaxPoints, opt.maxPoints);
  assert.deepEqual(result.data, [[time, 41.25, 41.25, "kW", 40, 42.5]]);
  await assert.rejects(sources.range(topic, { ...opt, column: "stopped" }), {
    status: 400,
  });
  await assert.rejects(sources.range(topic, { ...opt, incompatible: true }), {
    status: 400,
  });
  assert.deepEqual(calls, ["sample"]);
});
test("unavailable, ambiguous and forbidden paths never become storage misses", async () => {
  for (const [state, status] of [
    ["unavailable", 503],
    ["conflict", 409],
    ["forbidden", 403],
  ] as const) {
    const { resolve, calls } = subject({}, state);
    const sources = await resolve();
    assert.ok(sources.has(topic));
    await assert.rejects(sources.latest(topic, Date.parse(time)), { status });
    await assert.rejects(sources.range(topic, range), { status });
    assert.equal(calls.length, 0);
  }
});
test("rejects incomplete or oversized results and does not retry", async () => {
  for (const [response, status] of [
    [{ complete: false, rows: [] }, 422],
    [{ complete: true, rows: [row], extra: "x".repeat(5000) }, 413],
  ] as const) {
    const { resolve, calls } = subject(response);
    const sources = await resolve();
    await assert.rejects(sources.range(topic, range), { status });
    assert.deepEqual(calls, ["range"]);
  }
});
test("a disconnected client cannot initiate another provider read", async () => {
  const { resolve, calls, abort } = subject({ complete: true, rows: [] });
  const sources = await resolve();
  abort.abort();
  await assert.rejects(sources.range(topic, range), { name: "AbortError" });
  assert.equal(calls.length, 0);
});

test("product details preserve lot IDs and isolate unavailable sections", async () => {
  const product = { issuer: "mill", productType: "product" };
  const ops = ["order", "material"].map((id) => ({
    id,
    description: id,
    shape: "Table",
    product,
    reads: { latest: false, range: false, aggregates: [] },
    limits: { maxRows: 1, maxRangeMs: 1, maxBytes: 2048, timeoutMs: 1000 },
    columns: {
      productId: { type: "string", description: "Lot" },
      code: { type: "string", description: "Code" },
    },
  }));
  const definitions = bindVirtualAttributes(
    "sample",
    { protocol: 1, operations: ops },
    {
      protocol: 1,
      attributes: ops.map(({ id }) => ({
        id,
        operationId: id,
        topic: "demo/site/" + id,
      })),
    },
  );
  let forbidden = false;
  const reader = new VirtualReader(
    {
      controllerName: "a",
      controllerBase: "http://localhost",
      version: "1",
      instanceId: "1",
      launchId: "l",
    },
    async () => "reader",
    65536,
    async (url, options) => {
      if (String(url).endsWith("/products"))
        return Response.json({ protocol: 1, definitions });
      const { request } = JSON.parse(String(options?.body));
      assert.deepEqual(request.query, {
        ...product,
        mode: "product",
        productId: "001",
      });
      if (request.topic.endsWith("material"))
        return new Response(null, { status: forbidden ? 403 : 503 });
      return Response.json({
        complete: true,
        rows: [
          {
            time: "2026-01-01T00:00:00.000Z",
            columns: {
              productId: { type: "string", value: "001" },
              code: { type: "string", value: "0007" },
            },
          },
        ],
      });
    },
  );
  const run = () =>
    reader.productDetails("mill", "001", "user", new AbortController().signal);
  const result = await run();
  assert.equal(result.sections[0]?.fields?.[0]?.value, "0007");
  assert.equal(result.sections[1].status, "unavailable");
  forbidden = true;
  await assert.rejects(run(), /403/);
});

test("discovery is type-scoped and a trace can have no provider", async () => {
  const reader = new VirtualReader(
    {
      controllerName: "a",
      controllerBase: "http://localhost",
      version: "1",
      instanceId: "1",
      launchId: "l",
    },
    async () => "reader",
    65536,
    async (url, options) => {
      assert.match(String(url), /\/products$/);
      const { issuer, productType } = JSON.parse(String(options?.body));
      assert.deepEqual([issuer, productType], ["factory", "motor"]);
      return Response.json({ protocol: 1, definitions: [] });
    },
  );
  const result = await reader.productDetails(
    "factory",
    "001",
    "user",
    new AbortController().signal,
    "motor",
  );
  assert.deepEqual(result.sections, []);
  assert.equal(result.productType, "motor");
});

test("a definition for another product type is refused before a data call", async () => {
  const defs = bindVirtualAttributes(
    "assembly",
    {
      protocol: 1,
      operations: [
        {
          id: "warranty",
          description: "Warranty",
          shape: "Table",
          product: { issuer: "factory", productType: "pump" },
          reads: { latest: false, range: false, aggregates: [] },
          limits: {
            maxRows: 1,
            maxRangeMs: 1,
            maxBytes: 4096,
            timeoutMs: 1000,
          },
          columns: { productId: { type: "string", description: "Serial" } },
        },
      ],
    },
    {
      protocol: 1,
      attributes: [
        {
          id: "warranty",
          operationId: "warranty",
          topic: "demo/plant/warranty",
        },
      ],
    },
  );
  const reader = new VirtualReader(
    {
      controllerName: "a",
      controllerBase: "http://localhost",
      version: "1",
      instanceId: "1",
      launchId: "l",
    },
    async () => "reader",
    65536,
    async (url) => {
      assert.match(String(url), /\/products$/);
      return Response.json({ protocol: 1, definitions: defs });
    },
  );
  await assert.rejects(
    reader.productDetails(
      "factory",
      "001",
      "user",
      new AbortController().signal,
      "motor",
    ),
    { status: 502 },
  );
});
