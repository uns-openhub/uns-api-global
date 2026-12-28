import test from "node:test";
import assert from "node:assert/strict";
import {
  parseTrace,
  projectTrace,
  readProductTrace,
} from "../src/product-trace.js";

const time = "2026-01-01T10:00:00.000000Z";
const visit = (n: number, asset: string) => [
  "v" + n,
  1,
  time,
  "0001",
  n,
  asset,
  null,
  null,
  null,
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
  "0001",
  "confirmed",
  1,
  16,
]);
const scope = parseTrace({
  source: "mes",
  from: time,
  to: "2026-01-02T00:00:00Z",
  topics: ["enterprise/site/area/line/production/main/completed"],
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
test("partial, uncertain and legacy operations do not assert ancestry", () => {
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
  assert.equal(
    projectTrace("mes", ["0001"], old)[0].issues[0].status,
    "review",
  );
  const review = [...split[0]];
  review[8] = "review";
  review[7] = null;
  assert.equal(
    projectTrace("mes", ["C0"], [review])[0].issues[0].status,
    "review",
  );
});
test("a later correction supersedes the former parent before projection", () => {
  const original = [...split[0]];
  original[10] = 1;
  const corrected = [...original];
  corrected[1] = 2;
  corrected[7] = "0002";
  const [prior, current, child] = projectTrace(
    "mes",
    ["0001", "0002", "C0"],
    [corrected, original],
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
        "event_schema event_kind event_source fullTopic business_event_id event_revision time coil_id step_no aggregate_id batch_id input_coil_id lineage_status expected_input_count expected_output_count".split(
          " ",
        ),
      ),
    query: async (sql: string) => {
      assert.ok(sql.includes('"fullTopic"=\'' + scope.topics[0] + "'"));
      assert.ok(sql.includes("\"event_source\"='mes'"));
      return { data: split, raw: { count: 16 } };
    },
  };
}
test("nullable batch keys use the event ID and keep repeat visits separate", async () => {
  const result = await readProductTrace(scope, {
    ...archiveOptions(),
    query: async (sql) => {
      assert.match(sql, /partition by aggregate_id,coalesce\(batch_id,business_event_id\)/i);
      return { data: [visit(2, "mill"), visit(1, "mill")], raw: { count: 2 } };
    },
  });
  assert.deepEqual(result.products[0].timeline.map(s => s.sequence), [1, 2]);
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
