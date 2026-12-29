import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_BUCKET_AGGREGATE,
  DEFAULT_COUNTER_RESET_POLICY,
  DEFAULT_HISTORY_TRANSFORM,
  HttpError,
  buildBucketSql,
  buildBoundaryCounterDeltaResponse,
  compactCounterSql,
  planCounterReads,
  buildCounterDeltaBucketSql,
  buildCounterDeltaRawSql,
  buildCounterDeltaSourceSql,
  buildDataColumnList,
  buildDataSql,
  buildEntityDataSql,
  buildEntityBucketPartialSql,
  buildEntitySourceSql,
  buildDedupePartitionColumns,
  buildSourceCountSql,
  buildSourceSql,
  buildSummaryAggregateSql,
  buildSummaryBoundarySql,
  buildTimeOrder,
  buildWhere,
  parseCaptureSessionId,
  captureSessionPredicate,
  canApplyDedupe,
  clampLimit,
  computeCounterDeltaValue,
  counterBoundarySourceRange,
  deriveBucketMs,
  escapeLiteral,
  estimateBucketCount,
  extractAccessRules,
  extractBearerToken,
  extractQueryParams,
  extractScanRowCount,
  extractScopeSet,
  getQuestDbColumnNames,
  hasQueryValue,
  isNumericQuestDbType,
  isTopicAllowedByAccessRules,
  isSwaggerDefinitionRequest,
  mapQuestDbRowsToObjects,
  normalizeBasePath,
  isQueryDiagnosticsRequest,
  normalizeIsoTimestamp,
  normalizeRange,
  normalizeRequestPath,
  normalizeTopicPath,
  parseAggregateMode,
  parseCounterResetPolicy,
  parseCounterLimits,
  parseHistoryTransformMode,
  parsePositiveIntegerParam,
  parseTimeFieldPreference,
  parseUnsPath,
  quoteIdentifier,
  resolveMetricColumn,
  resolvePointTimeColumn,
  resolveRequestId,
  resolveTemporalStrategy,
  resolveTrend,
  resolveUnitColumn,
  sanitizeTable,
  stripDatasetFromQuestDbResponse,
  toBoolean,
  toNumber,
  toNullableString,
  type TableSchema,
} from "../src/catchall-helpers.js";

function makeSchema(columns: Array<[string, string?]>): TableSchema {
  return {
    columns: new Set(columns.map(([name]) => name)),
    orderedColumns: columns.map(([name]) => name),
    columnTypes: new Map(columns.map(([name, type]) => [name, type ?? "SYMBOL"])),
  };
}

const rawSchema = makeSchema([
  ["topic", "SYMBOL"],
  ["attribute", "SYMBOL"],
  ["asset", "SYMBOL"],
  ["objectType", "SYMBOL"],
  ["objectId", "SYMBOL"],
  ["valueType", "SYMBOL"],
  ["value", "DOUBLE"],
  ["numberValue", "DOUBLE"],
  ["uom", "VARCHAR"],
  ["timestamp", "TIMESTAMP"],
  ["interval", "LONG"],
  ["deleted", "BOOLEAN"],
  ["lastSeen", "TIMESTAMP"],
]);

const archiverSchema = makeSchema([
  ["time", "TIMESTAMP"],
  ["topic", "SYMBOL"],
  ["attribute", "SYMBOL"],
  ["asset", "SYMBOL"],
  ["objectType", "SYMBOL"],
  ["objectId", "SYMBOL"],
  ["eventId", "SYMBOL"],
  ["valueType", "SYMBOL"],
  ["deleted", "BOOLEAN"],
  ["lastSeen", "TIMESTAMP"],
  ["intervalStart", "TIMESTAMP"],
  ["intervalEnd", "TIMESTAMP"],
  ["interval", "LONG"],
  ["value", "DOUBLE"],
  ["numberValue", "DOUBLE"],
  ["uom", "VARCHAR"],
]);

test("path and query helpers normalize controller-style requests", () => {
  assert.equal(normalizeBasePath("api/catchall/"), "/api/catchall");
  assert.equal(
    normalizeTopicPath(
      "/api/catchall/enterprise%2Fsite%2Farea%2Ftp-1%2Fenergy-resource%2Fmain%2Fcurrent/",
      "/api/catchall",
    ),
    "enterprise/site/area/tp-1/energy-resource/main/current",
  );

  const query = extractQueryParams({
    query: { limit: "3", summaryOnly: false },
    originalUrl: "/api/catchall/foo?table=uns_sensor_data&bucketMs=60000",
    url: "/api/catchall/foo?table=ignored",
  });
  assert.deepEqual(query, {
    limit: "3",
    summaryOnly: false,
    table: "uns_sensor_data",
    bucketMs: "60000",
  });

  assert.deepEqual(parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current"), {
    fullPath: "enterprise/site/area/tp-1/energy-resource/main/current",
    topic: "enterprise/site/area",
    asset: "tp-1",
    objectType: "energy-resource",
    objectId: "main",
    attribute: "current",
  });
});

test("sub-asset paths keep parent assets in topic and leaf asset in asset", () => {
  const parsed = parseUnsPath("enterprise/site/area/line/furnace-1/material/main/daily-production");

  assert.deepEqual(parsed, {
    fullPath: "enterprise/site/area/line/furnace-1/material/main/daily-production",
    topic: "enterprise/site/area/line",
    asset: "furnace-1",
    objectType: "material",
    objectId: "main",
    attribute: "daily-production",
  });

  const where = buildWhere(
    parsed,
    { from: "2026-06-19T10:00:00.000Z", to: "2026-06-19T11:00:00.000Z" },
    resolveTemporalStrategy(rawSchema, "timestamp"),
    rawSchema,
  );

  assert.match(where, /"topic" = 'enterprise\/site\/area\/line'/);
  assert.match(where, /"asset" = 'furnace-1'/);
  assert.match(where, /"objectType" = 'material'/);
  assert.match(where, /"objectId" = 'main'/);
  assert.match(where, /"attribute" = 'daily-production'/);
});

test("Nested asset catch-all SQL filters by parent topic and leaf asset", () => {
  const parsed = parseUnsPath("enterprise/site/area/wash-line/pump-skid-1/equipment/main/temperature");
  assert.deepEqual(parsed, {
    fullPath: "enterprise/site/area/wash-line/pump-skid-1/equipment/main/temperature",
    topic: "enterprise/site/area/wash-line",
    asset: "pump-skid-1",
    objectType: "equipment",
    objectId: "main",
    attribute: "temperature",
  });

  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const range = {
    from: "2026-06-19T13:00:00.000Z",
    to: "2026-06-19T14:00:00.000Z",
  };
  const rawSql = buildDataSql("uns_sensor_data", parsed, range, 50, true, rawSchema, temporal).replace(/\s+/g, " ").trim();

  assert.match(rawSql, /WHERE "topic" = 'enterprise\/site\/area\/wash-line'/);
  assert.match(rawSql, /"asset" = 'pump-skid-1'/);
  assert.match(rawSql, /"objectType" = 'equipment'/);
  assert.match(rawSql, /"objectId" = 'main'/);
  assert.match(rawSql, /"attribute" = 'temperature'/);
  assert.match(rawSql, /LATEST ON "timestamp" PARTITION BY "topic", "asset", "objectType", "objectId", "attribute"/);
  assert.doesNotMatch(rawSql, /pump-skid-1\/equipment/);
});

test("basic parsing and validation helpers reject invalid input", () => {
  assert.equal(toNumber("42"), 42);
  assert.equal(toNumber("nope"), null);
  assert.equal(toBoolean("true"), true);
  assert.equal(toBoolean("yes"), true);
  assert.equal(toBoolean("0"), false);
  assert.equal(hasQueryValue(""), false);
  assert.equal(hasQueryValue("x"), true);
  assert.equal(clampLimit("200", 50, 100), 100);
  assert.equal(clampLimit(undefined, 50, 100), 50);
  assert.equal(sanitizeTable("uns_sensor_data"), "uns_sensor_data");
  assert.equal(sanitizeTable("uns_line-1-avg-temp_data"), "uns_line-1-avg-temp_data");
  assert.equal(sanitizeTable("bad table"), null);
  assert.equal(escapeLiteral("O'Hara"), "'O''Hara'");
  assert.equal(quoteIdentifier('bad"name'), '"bad""name"');
  assert.equal(DEFAULT_BUCKET_AGGREGATE, "last");
  assert.equal(DEFAULT_HISTORY_TRANSFORM, "raw");
  assert.equal(DEFAULT_COUNTER_RESET_POLICY, "new-value");

  assert.equal(parseTimeFieldPreference(undefined), "auto");
  assert.equal(parseTimeFieldPreference("interval"), "interval");
  assert.equal(parseAggregateMode(undefined), null);
  assert.equal(parseAggregateMode("SUM"), "sum");
  assert.equal(parseHistoryTransformMode(undefined), "raw");
  assert.equal(parseHistoryTransformMode("DELTA"), "delta");
  assert.equal(parseCounterResetPolicy(undefined), "new-value");
  assert.equal(parseCounterResetPolicy("null"), "null");
  assert.equal(parsePositiveIntegerParam("120", "maxPoints"), 120);

  assert.throws(() => parseTimeFieldPreference("bad"), (error: unknown) => {
    return error instanceof HttpError && error.status === 400;
  });
  assert.throws(() => parseAggregateMode("median"), (error: unknown) => {
    return error instanceof HttpError && error.status === 400;
  });
  assert.throws(() => parseHistoryTransformMode("rate"), (error: unknown) => {
    return error instanceof HttpError && error.status === 400;
  });
  assert.throws(() => parseCounterResetPolicy("rollover"), (error: unknown) => {
    return error instanceof HttpError && error.status === 400;
  });
  assert.throws(() => parsePositiveIntegerParam("0", "bucketMs"), (error: unknown) => {
    return error instanceof HttpError && error.status === 400;
  });
});

test("normalizeRange enforces lookback rules and swaps reversed bounds", () => {
  const swapped = normalizeRange("2026-03-07T12:00:00.000Z", "2026-03-07T10:00:00.000Z", {
    defaultLookbackHours: 24,
    maxLookbackHours: 168,
  });
  assert.equal(swapped.from, "2026-03-07T10:00:00.000Z");
  assert.equal(swapped.to, "2026-03-07T12:00:00.000Z");

  assert.throws(() => normalizeRange("bad", undefined, { defaultLookbackHours: 24, maxLookbackHours: 168 }), (error: unknown) => {
    return error instanceof HttpError && error.status === 400;
  });

  assert.throws(
    () =>
      normalizeRange("2026-03-01T00:00:00.000Z", "2026-03-10T00:00:00.000Z", {
        defaultLookbackHours: 24,
        maxLookbackHours: 24,
      }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test("temporal strategy uses timestamp by default and interval only when requested", () => {
  const intervalSchema = makeSchema([
    ["topic", "SYMBOL"],
    ["intervalStart", "TIMESTAMP"],
    ["intervalEnd", "TIMESTAMP"],
    ["timestamp", "TIMESTAMP"],
  ]);
  assert.deepEqual(resolveTemporalStrategy(intervalSchema, "auto"), {
    mode: "timestamp",
    fromColumn: "timestamp",
    toColumn: "timestamp",
    orderBy: '"timestamp" DESC',
  });
  assert.deepEqual(resolveTemporalStrategy(intervalSchema, "interval"), {
    mode: "interval",
    fromColumn: "intervalStart",
    toColumn: "intervalEnd",
    orderBy: '"intervalStart" DESC, "timestamp" DESC',
  });

  assert.equal(resolveTemporalStrategy(rawSchema, "auto").mode, "timestamp");
  assert.throws(
    () => resolveTemporalStrategy(rawSchema, "interval"),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test("temporal strategy prefers the archiver designated time column and keeps timestamp compatibility", () => {
  assert.equal(resolvePointTimeColumn(archiverSchema), "time");
  assert.deepEqual(resolveTemporalStrategy(archiverSchema, "auto"), {
    mode: "timestamp",
    fromColumn: "time",
    toColumn: "time",
    orderBy: '"time" DESC',
  });
  assert.deepEqual(resolveTemporalStrategy(archiverSchema, "timestamp"), {
    mode: "timestamp",
    fromColumn: "time",
    toColumn: "time",
    orderBy: '"time" DESC',
  });
  assert.deepEqual(resolveTemporalStrategy(archiverSchema, "interval"), {
    mode: "interval",
    fromColumn: "intervalStart",
    toColumn: "intervalEnd",
    orderBy: '"intervalStart" DESC, "time" DESC',
  });

  const schemaWithBothNames = makeSchema([
    ["time", "TIMESTAMP"],
    ["timestamp", "TIMESTAMP"],
    ["topic", "SYMBOL"],
  ]);
  assert.equal(resolvePointTimeColumn(schemaWithBothNames), "time");
  assert.equal(resolvePointTimeColumn(rawSchema), "timestamp");
});

test("archiver schema history SQL filters, orders, and deduplicates on time", () => {
  const parsed = parseUnsPath(
    "forge-group/novasteel/hot-rolling/hrm-descaling/equipment/pump-1/current",
  );
  const temporal = resolveTemporalStrategy(archiverSchema, "auto");
  const range = {
    from: "2026-07-27T12:43:14.839Z",
    to: "2026-07-27T12:48:14.839Z",
  };
  const sql = buildDataSql(
    "forge_group_hrm_descaling_data",
    parsed,
    range,
    200,
    true,
    archiverSchema,
    temporal,
  ).replace(/\s+/g, " ").trim();

  assert.match(sql, /"time" >= '2026-07-27T12:43:14.839Z'/);
  assert.match(sql, /"time" <= '2026-07-27T12:48:14.839Z'/);
  assert.match(sql, /LATEST ON "time" PARTITION BY/);
  assert.match(sql, /ORDER BY "time" DESC LIMIT 200$/);
  assert.equal(canApplyDedupe(true, archiverSchema), true);
  assert.equal(resolveMetricColumn(archiverSchema, parsed), "numberValue");
});

test("raw mode SQL covers the simplest latest 3 records from/to use case", () => {
  const parsed = parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current");
  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const range = {
    from: "2026-03-06T10:00:00.000Z",
    to: "2026-03-06T11:00:00.000Z",
  };

  const rawSql = buildDataSql("uns_sensor_data", parsed, range, 3, false, rawSchema, temporal).replace(/\s+/g, " ").trim();
  assert.match(rawSql, /WHERE "topic" = 'enterprise\/site\/area'/);
  assert.match(rawSql, /"attribute" = 'current'/);
  assert.match(rawSql, /"timestamp" >= '2026-03-06T10:00:00.000Z'/);
  assert.match(rawSql, /"timestamp" <= '2026-03-06T11:00:00.000Z'/);
  assert.match(rawSql, /ORDER BY "timestamp" DESC LIMIT 3$/);
  assert.equal(rawSql.includes("LATEST ON"), false);

  const dedupedSql = buildDataSql("uns_sensor_data", parsed, range, 3, true, rawSchema, temporal).replace(/\s+/g, " ").trim();
  assert.match(dedupedSql, /LATEST ON "timestamp" PARTITION BY "topic", "asset", "objectType", "objectId", "attribute"/);
});

test("identity-aware raw SQL unions resolved identity rows with bounded legacy topic rows", () => {
  const schema = makeSchema([
    "topic", "asset", "objectType", "objectId", "attribute", "numberValue", "time",
    "stableEntityId", "identityResolution", "identityTimeBasis", "identityBindingDigest",
  ].map((column) => [column]));
  const sql = buildEntityDataSql(
    "uns_data",
    "11111111-1111-4111-8111-111111111111",
    parseUnsPath("enterprise/site/line-a/PRESS-14/equipment/main/temperature"),
    { from: "2026-09-01T00:00:00.000Z", to: "2026-09-02T00:00:00.000Z" },
    100,
    false,
    schema,
    resolveTemporalStrategy(schema, "auto"),
  );
  assert.match(sql, /"stableEntityId" = '11111111-1111-4111-8111-111111111111'/);
  assert.match(sql, /"identityResolution" = 'resolved'/);
  assert.match(sql, /"stableEntityId" IS NULL/);
  assert.match(sql, /"topic" = 'enterprise\/site\/line-a'/);
  assert.match(sql, /"asset" = 'PRESS-14'/);
  assert.match(sql, /"time" >= '2026-09-01T00:00:00.000Z'/);
  assert.match(sql, /"time" <= '2026-09-02T00:00:00.000Z'/);
});

test("identity-aware sampled source keeps stable identity and legacy path fallback", () => {
  const schema = makeSchema([
    "topic", "asset", "objectType", "objectId", "attribute", "numberValue", "uom", "time",
    "stableEntityId", "identityResolution", "identityTimeBasis", "identityBindingDigest",
  ].map((column) => [column]));
  const sql = buildEntitySourceSql(
    "uns_data",
    "11111111-1111-4111-8111-111111111111",
    parseUnsPath("enterprise/site/line-a/PRESS-14/equipment/main/temperature"),
    { from: "2026-09-01T00:00:00.000Z", to: "2026-09-02T00:00:00.000Z" },
    false,
    schema,
    resolveTemporalStrategy(schema, "auto"),
    ["numberValue", "uom"],
  ).replace(/\s+/g, " ").trim();
  assert.match(sql, /^SELECT "numberValue", "uom", "time" FROM "uns_data" WHERE/);
  assert.match(sql, /"stableEntityId" = '11111111-1111-4111-8111-111111111111'/);
  assert.match(sql, /"identityResolution" = 'resolved'/);
  assert.match(sql, /"stableEntityId" IS NULL/);
  assert.match(sql, /"topic" = 'enterprise\/site\/line-a'/);
  assert.match(sql, /"time" >= '2026-09-01T00:00:00.000Z'/);
  assert.match(sql, /"time" <= '2026-09-02T00:00:00.000Z'/);
});

test("entity bucket partial SQL exposes mergeable aggregate evidence", () => {
  const sql = buildEntityBucketPartialSql(
    'SELECT "numberValue", "uom", "time" FROM "uns_data"',
    { mode: "timestamp", fromColumn: "time", toColumn: "time", orderBy: '"time" DESC' },
    "numberValue",
    "uom",
    60_000,
  ).replace(/\s+/g, " ").trim();
  assert.match(sql, /timestamp_floor\('60000T', "time"\) AS "timestamp"/);
  assert.match(sql, /count\(\) AS "__entityRowCount"/);
  assert.match(sql, /count\("numberValue"\) AS "__entityValueCount"/);
  assert.match(sql, /sum\("numberValue"\) AS "__entitySum"/);
  assert.match(sql, /last\("time"\) AS "__entityLastTimestamp"/);
  assert.match(sql, /last\("uom"\) AS "__entityUom"/);
});

test("exclusive range end prevents double counting at a binding boundary", () => {
  const schema = makeSchema([["topic"], ["numberValue"], ["time"]]);
  const where = buildWhere(
    parseUnsPath("enterprise/site/line-a/PRESS-14/equipment/main/temperature"),
    { from: "2026-09-01T09:00:00Z", to: "2026-09-01T10:00:00Z", toExclusive: true },
    resolveTemporalStrategy(schema, "auto"),
    schema,
  );
  assert.match(where, /"time" < '2026-09-01T10:00:00Z'/);
  assert.doesNotMatch(where, /"time" <=/);
});

test("schema-aware raw helpers keep preferred columns first and apply dedupe only when possible", () => {
  assert.deepEqual(buildDataColumnList(rawSchema), [
    "topic",
    "attribute",
    "asset",
    "objectType",
    "objectId",
    "valueType",
    "value",
    "numberValue",
    "uom",
    "timestamp",
    "interval",
    "deleted",
    "lastSeen",
  ]);

  assert.deepEqual(buildDedupePartitionColumns(rawSchema), [
    "topic",
    "asset",
    "objectType",
    "objectId",
    "attribute",
  ]);

  assert.equal(canApplyDedupe(true, rawSchema), true);
  assert.equal(canApplyDedupe(false, rawSchema), false);
  assert.equal(canApplyDedupe(true, makeSchema([["topic"], ["attribute"]])), false);
});

test("where clause falls back to topic-only tables and rejects schemas without UNS path columns", () => {
  const topicOnlySchema = makeSchema([
    ["topic", "SYMBOL"],
    ["timestamp", "TIMESTAMP"],
  ]);
  const where = buildWhere(
    parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current"),
    { from: "2026-03-06T10:00:00.000Z", to: "2026-03-06T11:00:00.000Z" },
    resolveTemporalStrategy(topicOnlySchema, "timestamp"),
    topicOnlySchema,
  );
  assert.match(where, /^"topic" = 'enterprise\/site\/area'/);

  const fallbackWhere = buildWhere(
    { fullPath: "enterprise/site/area/topic-only" },
    { from: "2026-03-06T10:00:00.000Z", to: "2026-03-06T11:00:00.000Z" },
    resolveTemporalStrategy(topicOnlySchema, "timestamp"),
    topicOnlySchema,
  );
  assert.match(fallbackWhere, /^"topic" = 'enterprise\/site\/area\/topic-only'/);

  assert.throws(
    () =>
      buildWhere(
        parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current"),
        { from: "2026-03-06T10:00:00.000Z", to: "2026-03-06T11:00:00.000Z" },
        { mode: "timestamp", fromColumn: "timestamp", toColumn: "timestamp", orderBy: '"timestamp" DESC' },
        makeSchema([["timestamp", "TIMESTAMP"]]),
      ),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test("metric resolution handles attribute-specific, fallback, single dynamic, and error cases", () => {
  const attributeSchema = makeSchema([
    ["topic", "SYMBOL"],
    ["current", "DOUBLE"],
    ["uom", "VARCHAR"],
    ["timestamp", "TIMESTAMP"],
  ]);
  assert.equal(resolveMetricColumn(attributeSchema, parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current")), "current");
  assert.equal(resolveUnitColumn(attributeSchema), "uom");

  assert.equal(resolveMetricColumn(rawSchema, parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current")), "numberValue");

  const singleDynamicNumeric = makeSchema([
    ["topic", "SYMBOL"],
    ["pressure", "DOUBLE"],
    ["timestamp", "TIMESTAMP"],
  ]);
  assert.equal(resolveMetricColumn(singleDynamicNumeric, parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current")), "pressure");

  const noNumeric = makeSchema([
    ["topic", "SYMBOL"],
    ["status", "SYMBOL"],
    ["timestamp", "TIMESTAMP"],
  ]);
  assert.throws(
    () => resolveMetricColumn(noNumeric, parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current")),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );

  const ambiguous = makeSchema([
    ["topic", "SYMBOL"],
    ["currentA", "DOUBLE"],
    ["currentB", "DOUBLE"],
    ["timestamp", "TIMESTAMP"],
  ]);
  assert.throws(
    () => resolveMetricColumn(ambiguous, parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current")),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test("bucket derivation and SQL generation support aggregate chart output", () => {
  const range = { from: "2026-03-06T10:00:00.000Z", to: "2026-03-06T11:00:00.000Z" };
  const bucketMs = deriveBucketMs(range, 120);
  const fromMs = Date.parse(range.from);
  const toMs = Date.parse(range.to);
  assert.equal(estimateBucketCount(fromMs, toMs, bucketMs) <= 120, true);
  assert.equal(bucketMs > 0, true);

  const sourceSql = buildSourceSql(
    "uns_sensor_data",
    parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current"),
    range,
    false,
    rawSchema,
    resolveTemporalStrategy(rawSchema, "timestamp"),
    ["numberValue", "uom"],
  );
  const bucketSql = buildBucketSql(
    sourceSql,
    resolveTemporalStrategy(rawSchema, "timestamp"),
    "numberValue",
    "uom",
    "avg",
    60000,
  ).replace(/\s+/g, " ").trim();
  assert.match(bucketSql, /timestamp_floor\('60000T', "timestamp"\) AS bucketTimestamp/);
  assert.match(bucketSql, /avg\("numberValue"\) AS value/);
  assert.match(bucketSql, /last\("uom"\) AS uom/);
  assert.match(bucketSql, /ORDER BY 1 ASC$/);
});

test("counter delta SQL derives raw row deltas at query time", () => {
  const parsed = parseUnsPath("enterprise/site/area/tp-1/energy-resource/main/current");
  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const range = {
    from: "2026-03-06T10:00:00.000Z",
    to: "2026-03-06T11:00:00.000Z",
  };
  const sourceSql = buildSourceSql("uns_sensor_data", parsed, range, false, rawSchema, temporal, ["numberValue", "uom"]);

  const deltaSourceSql = buildCounterDeltaSourceSql(sourceSql, temporal, "numberValue", "uom", "new-value")
    .replace(/\s+/g, " ")
    .trim();
  assert.match(deltaSourceSql, /lag\("numberValue"\) OVER \(ORDER BY "timestamp" ASC\) AS "previousCounterValue"/);
  assert.match(deltaSourceSql, /"previousCounterValue" IS NOT NULL/);
  assert.match(deltaSourceSql, /ELSE "counterValue" END AS "value"/);
  assert.match(deltaSourceSql, /"uom" AS "uom"/);

  const rawDeltaSql = buildCounterDeltaRawSql(deltaSourceSql, 50).replace(/\s+/g, " ").trim();
  assert.match(rawDeltaSql, /ORDER BY "timestamp" DESC LIMIT 50$/);

  const bucketDeltaSql = buildCounterDeltaBucketSql(deltaSourceSql, "uom", 60000).replace(/\s+/g, " ").trim();
  assert.match(bucketDeltaSql, /timestamp_floor\('60000T', "timestamp"\) AS bucketTimestamp/);
  assert.match(bucketDeltaSql, /sum\("value"\) AS value/);
  assert.match(bucketDeltaSql, /last\("uom"\) AS uom/);
  assert.match(bucketDeltaSql, /ORDER BY 1 ASC$/);

  const nullResetSql = buildCounterDeltaSourceSql(sourceSql, temporal, "numberValue", null, "null")
    .replace(/\s+/g, " ")
    .trim();
  assert.match(nullResetSql, /ELSE null END AS "value"/);
  assert.match(nullResetSql, /AND "counterValue" >= "previousCounterValue"/);
});

test("counter delta value derives live deltas from adjacent counter states", () => {
  assert.deepEqual(computeCounterDeltaValue(120, 100, "new-value"), {
    absoluteValue: 120,
    previousValue: 100,
    delta: 20,
    reset: false,
  });
  assert.deepEqual(computeCounterDeltaValue(10, 120, "new-value"), {
    absoluteValue: 10,
    previousValue: 120,
    delta: 10,
    reset: true,
  });
  assert.deepEqual(computeCounterDeltaValue(10, 120, "null"), {
    absoluteValue: 10,
    previousValue: 120,
    delta: null,
    reset: true,
  });
  assert.deepEqual(computeCounterDeltaValue(120, null, "new-value"), {
    absoluteValue: 120,
    previousValue: null,
    delta: null,
    reset: false,
  });
  assert.equal(computeCounterDeltaValue("not-a-number", 100, "new-value"), null);
});

test("counter boundary source range expands around full buckets only", () => {
  assert.deepEqual(
    counterBoundarySourceRange(
      {
        from: "2026-03-06T10:00:30.000Z",
        to: "2026-03-06T10:02:30.000Z",
      },
      60_000,
    ),
    {
      from: "2026-03-06T09:59:00.000Z",
      to: "2026-03-06T10:04:00.000Z",
    },
  );

  const range = {
    from: "2026-03-06T10:00:00.000Z",
    to: "2026-03-06T10:00:30.000Z",
  };
  assert.deepEqual(counterBoundarySourceRange(range, 60_000), range);
});

test("counter boundary response interpolates bucket edges and skips partial buckets", () => {
  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const sourceResult = {
    data: [
      ["2026-03-06T09:59:00.000Z", 90, "Nm3"],
      ["2026-03-06T10:00:00.000Z", 100, "Nm3"],
      ["2026-03-06T10:00:59.000Z", 110, "Nm3"],
      ["2026-03-06T10:01:02.000Z", 120, "Nm3"],
      ["2026-03-06T10:02:00.000Z", 130, "Nm3"],
      ["2026-03-06T10:03:00.000Z", 140, "Nm3"],
    ],
    raw: {
      columns: [
        { name: "timestamp", type: "TIMESTAMP" },
        { name: "numberValue", type: "DOUBLE" },
        { name: "uom", type: "STRING" },
      ],
      count: 6,
    },
  };

  const exactRange = buildBoundaryCounterDeltaResponse(
    sourceResult,
    "SELECT raw counter rows",
    {
      from: "2026-03-06T10:00:00.000Z",
      to: "2026-03-06T10:02:00.000Z",
    },
    temporal,
    "numberValue",
    "uom",
    60_000,
    "new-value",
  );
  assert.equal(exactRange.data.length, 2);
  assert.deepEqual((exactRange.raw.columns as Array<{ name: string }>).map(column => column.name), [
    "timestamp",
    "value",
    "uom",
  ]);
  assert.equal((exactRange.data[0] as unknown[])[0], "2026-03-06T10:00:00.000Z");
  assert.ok(Math.abs(Number((exactRange.data[0] as unknown[])[1]) - 13.333333333333329) < 1e-9);
  assert.equal((exactRange.data[0] as unknown[])[2], "Nm3");
  assert.equal((exactRange.data[1] as unknown[])[0], "2026-03-06T10:01:00.000Z");
  assert.ok(Math.abs(Number((exactRange.data[1] as unknown[])[1]) - 16.66666666666667) < 1e-9);

  const partialRange = buildBoundaryCounterDeltaResponse(
    sourceResult,
    "SELECT raw counter rows",
    {
      from: "2026-03-06T10:00:30.000Z",
      to: "2026-03-06T10:02:30.000Z",
    },
    temporal,
    "numberValue",
    "uom",
    60_000,
    "new-value",
  );
  assert.deepEqual(
    partialRange.data.map(row => (row as unknown[])[0]),
    ["2026-03-06T10:01:00.000Z"],
  );
});

test("counter boundary response handles resets by policy", () => {
  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const sourceResult = {
    data: [
      ["2026-03-06T10:00:00.000Z", 100],
      ["2026-03-06T10:01:00.000Z", 120],
      ["2026-03-06T10:02:00.000Z", 10],
      ["2026-03-06T10:03:00.000Z", 30],
    ],
    raw: {
      columns: [
        { name: "timestamp", type: "TIMESTAMP" },
        { name: "numberValue", type: "DOUBLE" },
      ],
      count: 4,
    },
  };
  const range = {
    from: "2026-03-06T10:00:00.000Z",
    to: "2026-03-06T10:03:00.000Z",
  };

  const newValue = buildBoundaryCounterDeltaResponse(
    sourceResult,
    "SELECT reset counter rows",
    range,
    temporal,
    "numberValue",
    null,
    60_000,
    "new-value",
  );
  assert.deepEqual(newValue.data.map(row => (row as unknown[])[1]), [20, 10, 20]);

  const nullPolicy = buildBoundaryCounterDeltaResponse(
    sourceResult,
    "SELECT reset counter rows",
    range,
    temporal,
    "numberValue",
    null,
    60_000,
    "null",
  );
  assert.deepEqual(nullPolicy.data.map(row => (row as unknown[])[1]), [20, 0, 20]);
});

test("summary SQL and formatting helpers support full-range summaries", () => {
  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const summaryAggregateSql = buildSummaryAggregateSql("SELECT * FROM foo", "numberValue").replace(/\s+/g, " ").trim();
  assert.match(summaryAggregateSql, /^SELECT count\(\) AS sampleCount, avg\("numberValue"\) AS avgValue,/);

  const boundarySql = buildSummaryBoundarySql("SELECT * FROM foo", temporal, "numberValue", "uom", "DESC").replace(/\s+/g, " ").trim();
  assert.match(boundarySql, /"timestamp" AS boundaryTimestamp/);
  assert.match(boundarySql, /"numberValue" AS boundaryValue/);
  assert.match(boundarySql, /"uom" AS boundaryUom/);
  assert.match(boundarySql, /ORDER BY "timestamp" DESC LIMIT 1$/);

  assert.equal(buildTimeOrder(temporal, "ASC"), '"timestamp" ASC');
  assert.equal(buildSourceCountSql("SELECT * FROM foo").replace(/\s+/g, " ").trim(), 'SELECT count() AS sourceRowCount FROM (SELECT * FROM foo)');
  assert.equal(normalizeIsoTimestamp("2026-03-06T10:47:41.610000Z"), "2026-03-06T10:47:41.610Z");
  assert.equal(toNullableString(" A "), "A");
  assert.equal(resolveTrend(1, 2), "rising");
  assert.equal(resolveTrend(2, 1), "falling");
  assert.equal(resolveTrend(2, 2), "steady");
  assert.equal(resolveTrend(null, 2), "unknown");
});

test("QuestDB response helpers map tuple datasets and counts correctly", () => {
  const raw = {
    columns: [
      { name: "topic", type: "SYMBOL" },
      { name: "timestamp", type: "TIMESTAMP" },
      { name: "numberValue", type: "DOUBLE" },
    ],
    count: 3,
  } as Record<string, unknown>;

  assert.deepEqual(getQuestDbColumnNames(raw), ["topic", "timestamp", "numberValue"]);
  assert.deepEqual(mapQuestDbRowsToObjects([["enterprise/site/area", "2026-03-06T10:47:41.610000Z", 2028]], raw), [
    {
      topic: "enterprise/site/area",
      timestamp: "2026-03-06T10:47:41.610000Z",
      numberValue: 2028,
    },
  ]);

  assert.deepEqual(stripDatasetFromQuestDbResponse({ dataset: [1, 2], count: 2 }, "SELECT 1"), {
    count: 2,
    query: "SELECT 1",
  });
  assert.deepEqual(stripDatasetFromQuestDbResponse([1, 2, 3], "SELECT 1"), {
    query: "SELECT 1",
    format: "array",
    rowCount: 3,
  });
  assert.equal(extractScanRowCount({ count: 3, rowCount: 2 }), 3);
});

test("auth and request-id helpers normalize claims and headers", () => {
  const requestId = resolveRequestId(undefined);
  assert.equal(typeof requestId, "string");
  assert.equal(requestId.length > 0, true);
  assert.equal(resolveRequestId(" abc "), "abc");

  assert.equal(extractBearerToken("Bearer token123"), "token123");
  assert.equal(extractBearerToken(["Bearer token456"]), "token456");
  assert.equal(extractBearerToken("Basic nope"), null);

  assert.deepEqual(
    Array.from(
      extractScopeSet({
        scope: "read:uns write:uns",
        scopes: ["UNS:READ"],
        permissions: ["read:*"],
      }),
    ).sort(),
    ["read:*", "read:uns", "uns:read", "write:uns"],
  );

  assert.deepEqual(extractAccessRules({ accessRules: ["#/foo/", " bar "], pathFilter: "/baz/" }), [
    "#/foo",
    "bar",
    "baz",
  ]);

  assert.equal(
    isTopicAllowedByAccessRules("enterprise/site/utilities/north/gas-meter/natural-gas/interval-consumption", ["enterprise/site/utilities/#"]),
    true,
  );
  assert.equal(
    isTopicAllowedByAccessRules("enterprise/site/utilities/north/gas-meter/natural-gas/interval-consumption", [
      "enterprise/site/utilities/bi-export-api/process-segment/energy-consumption/data",
    ]),
    false,
  );
});

test("request path helpers recognize swagger routes and numeric type support", () => {
  assert.equal(normalizeRequestPath("api//catchall///"), "/api/catchall");
  assert.equal(isSwaggerDefinitionRequest("/swagger", undefined), true);
  assert.equal(isSwaggerDefinitionRequest("/docs/catchall-swagger.json", "/uns-api-global/general-api/catchall-swagger.json"), true);
  assert.equal(isSwaggerDefinitionRequest("/api/catchall/enterprise/site/area", "/uns-api-global/general-api/catchall-swagger.json"), false);
  assert.equal(isNumericQuestDbType("DOUBLE"), true);
  assert.equal(isNumericQuestDbType("BOOLEAN"), false);
});

test("query diagnostics recognizes controller rebasing without classifying topic suffixes", () => {
  for (const path of ["/diagnostics/queries", "/api/diagnostics/queries", "/api/catchall/diagnostics/queries", "/catchall/diagnostics/queries", "api//diagnostics/queries/"]) {
    assert.equal(isQueryDiagnosticsRequest(path, "/api/catchall"), true);
  }
  assert.equal(isQueryDiagnosticsRequest("/custom/diagnostics/queries", "/custom/"), true);
  for (const path of ["/enterprise/site/diagnostics/queries", "/api/catchall/enterprise/diagnostics/queries", "/api/diagnostics/query", "/api/catchall/diagnostics/queries/extra"]) {
    assert.equal(isQueryDiagnosticsRequest(path, "/api/catchall"), false);
  }
});


test("Capture session restriction is validated and ANDed before raw limits", () => {
  const schema = makeSchema([["topic"], ["sessionId"], ["timestamp", "TIMESTAMP"]]);
  const path = {fullPath: "enterprise/site/area/line/output", captureSessionId: "a-b_1.2:3"};
  const temporal = resolveTemporalStrategy(schema, "timestamp");
  const where = buildWhere(path, {from: "2026-10-07T00:00:00Z", to: "2026-10-07T00:01:00Z"}, temporal, schema);
  assert.match(where, /"topic" = 'enterprise\/site\/area\/line\/output' AND "sessionId" = 'a-b_1.2:3' AND/);
  assert.match(buildDataSql("capture_table", path, {}, 2, false, schema, temporal), /"sessionId" = 'a-b_1.2:3'[\s\S]*LIMIT 2/);
  assert.equal(parseCaptureSessionId(undefined), undefined);
  for (const invalid of ["", " a", "a' OR 1=1", "a\n", "a".repeat(129), [], 5]) assert.throws(() => parseCaptureSessionId(invalid), /sessionId/);
  assert.throws(() => captureSessionPredicate("safe", new Set(["timestamp", "topic"])), /sessionId column/);
  assert.throws(() => buildWhere({fullPath:"no-path",captureSessionId:"safe"}, {}, temporal, makeSchema([["sessionId"],["timestamp"]])), /UNS path columns/);
});


test("auto resolves interval-only history without changing point-time preference", () => {
  const schema = makeSchema([["topic", "SYMBOL"], ["intervalStart", "TIMESTAMP"], ["intervalEnd", "TIMESTAMP"]]);
  assert.deepEqual(resolveTemporalStrategy(schema, "auto"), {
    mode: "interval", fromColumn: "intervalStart", toColumn: "intervalEnd", orderBy: '\"intervalStart\" DESC',
  });
  assert.deepEqual(resolveTemporalStrategy(schema, "auto"), resolveTemporalStrategy(schema, "interval"));
  assert.throws(() => resolveTemporalStrategy(schema, "timestamp"), (error: unknown) => error instanceof HttpError && error.status === 400);
  assert.throws(() => resolveTemporalStrategy(makeSchema([["intervalStart", "TIMESTAMP"]]), "auto"), (error: unknown) => error instanceof HttpError && error.status === 400);
});

test('explicit identity binding consistency rejects unsupported values', async () => {
  const {parseBindingConsistency}=await import('../src/catchall-helpers.js');
  assert.equal(parseBindingConsistency(undefined),'cached');assert.equal(parseBindingConsistency('cached'),'cached');assert.equal(parseBindingConsistency('current'),'current');
  for(const value of [true,1,{},'fresh','']) assert.throws(()=>parseBindingConsistency(value),/bindingConsistency/);
});


test("resolved identity rows remain scoped to the concrete source during overlapping bindings", () => {
  const schema = makeSchema(["topic", "asset", "objectType", "objectId", "attribute", "numberValue", "time",
    "stableEntityId", "identityResolution", "identityTimeBasis", "identityBindingDigest"].map(column => [column]));
  for (const line of ["line-a", "line-b"]) {
    const sql = buildEntitySourceSql("uns_data", "11111111-1111-4111-8111-111111111111",
      parseUnsPath(`enterprise/site/${line}/PRESS-14/equipment/main/temperature`),
      {from:"2026-09-01T00:00:00.000Z",to:"2026-09-02T00:00:00.000Z",toExclusive:true},
      false, schema, resolveTemporalStrategy(schema,"auto"),["numberValue"]).replace(/\s+/g," ").trim();
    const resolvedBranch=sql.split(" OR ")[0]!;
    assert(resolvedBranch.includes(`"topic" = 'enterprise/site/${line}'`));
    assert(resolvedBranch.includes(`"asset" = 'PRESS-14'`));
    assert(sql.includes(`"time" < '2026-09-02T00:00:00.000Z'`));
    assert(!sql.includes(line==='line-a'?'line-b':'line-a'));
  }
});

test("identity-enriched fullTopic identifies the exact interval source and insufficient schemas fail closed", () => {
  const path="enterprise/site/line-a/PRESS-14/equipment/main/temperature";
  const columns=["topic","asset","objectType","objectId","attribute","numberValue","time","stableEntityId","identityResolution"];
  const schema=makeSchema([...columns,"fullTopic"].map(column=>[column]));
  const sql=buildEntitySourceSql("uns_data","11111111-1111-4111-8111-111111111111",parseUnsPath(path),{},false,schema,resolveTemporalStrategy(schema,"auto"),["numberValue"]);
  assert(sql.split(" OR ")[0]!.includes(`"fullTopic" = '${path}'`));
  const insufficient=makeSchema(columns.filter(column=>column!=="topic").map(column=>[column]));
  assert.throws(()=>buildEntitySourceSql("uns_data","11111111-1111-4111-8111-111111111111",parseUnsPath(path),{},false,insufficient,resolveTemporalStrategy(insufficient,"auto"),["numberValue"]),/exact source path/);
});

test("nested Asset legacy observations prefer exact fullTopic when tuple parsing changes after a return move", () => {
  const path="enterprise/site/store/cassette/upper-roll/equipment/main/temperature";
  const schema=makeSchema(["topic","asset","objectType","objectId","attribute","numberValue","timestamp","fullTopic","stableEntityId","identityResolution"].map(c=>[c]));
  const parsed={...parseUnsPath(path),topic:"enterprise/site/store/cassette/upper-roll",asset:undefined};
  const sql=buildEntitySourceSql("uns_data","11111111-1111-4111-8111-111111111111",parsed,{},false,schema,resolveTemporalStrategy(schema,"auto"),["numberValue"]).replace(/\s+/g," ");
  assert(sql.includes(`"stableEntityId" IS NULL AND ("fullTopic" = '${path}' OR ("fullTopic" IS NULL AND `));
  assert.equal(sql.split(`"fullTopic" = '${path}'`).length-1,2,"Both resolved and legacy rows must use the exact source path");
  assert(sql.includes(`"stableEntityId" = '11111111-1111-4111-8111-111111111111'`));
  assert(!sql.includes("lower-roll"));
});

test("strict delta validates each requested modulus and requires sampled reads", () => {
  const options = { counterMaxGapMs: 65000, counterRollover: { a: 100000000 } };
  const limits = parseCounterLimits(options, ["a", "b"], true);
  assert.deepEqual(limits.get("a"), { maxGapMs: 65000, rollover: 100000000 });
  assert.deepEqual(limits.get("b"), { maxGapMs: 65000 });
  assert.throws(() => parseCounterLimits(options, ["b"], true));
  assert.throws(() => parseCounterLimits(options, ["a"], false));
  for (const invalid of [0, -1, NaN, true, [], "bad"]) {
    assert.throws(() => parseCounterLimits({ counterMaxGapMs: invalid }, ["a"], true));
    assert.throws(() => parseCounterLimits({ ...options, counterRollover: invalid }, ["a"], true));
  }
});

test("strict deltas split a wrap once, reject gaps and recover after resets", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
  const run = (pairs: number[][], gap = 65000) => buildBoundaryCounterDeltaResponse(
    { data: pairs.map(([s,v]) => [at(s!), v, "kWh"]), raw: {
      columns: [{name:"timestamp",type:"TIMESTAMP"},{name:"numberValue",type:"DOUBLE"},{name:"uom",type:"STRING"}],
      count: pairs.length,
    } }, "select", { from: at(0), to: at(120) }, resolveTemporalStrategy(rawSchema, "timestamp"),
    "numberValue", "uom", 60000, "new-value", null, { maxGapMs: gap, rollover: 100000000 },
  ).data;
  assert.deepEqual(run([[0,99999995],[55,99999995],[65,69],[120,69]]), [[at(0),37,"kWh"],[at(60),37,"kWh"]]);
  assert.deepEqual(run([[0,99999995],[60,69],[120,70]],60000), [[at(0),74,"kWh"],[at(60),1,"kWh"]]);
  assert.deepEqual(run([[0,99999995],[60,69],[120,70]],59999), []);
  assert.deepEqual(run([[0,5000],[60,1],[120,3]]), [[at(60),2,"kWh"]]);
  assert.deepEqual(run([[0,1],[10,2],[60,3],[90,4],[120,5]],30000), [[at(60),2,"kWh"]]);
  assert.throws(() => run([[0,1],[0,2],[60,4]]));
  assert.throws(() => run([[0,100000000],[60,4]]));
});

test("strict counter SQL summarizes the scoped source only for supported counter types", () => {
  const source = "SELECT * FROM meters WHERE asset = 'motor'";
  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const strict = { maxGapMs: 30000 };
  const sql = compactCounterSql(source, temporal, "numberValue", "uom", 60000, strict, rawSchema);
  assert.ok(sql.includes(`FROM (${source})`));
  assert.match(sql, /lag\(v\) OVER \(ORDER BY ts\)/);
  assert.match(sql, /GROUP BY bucket, units/);
  assert.equal(compactCounterSql(source, temporal, "numberValue", "uom", 60000, undefined, rawSchema), source);
  assert.equal(compactCounterSql(source, temporal, "numberValue", null, 60000, strict,
    makeSchema([["timestamp", "TIMESTAMP"], ["numberValue", "LONG"]])), source);
  assert.equal(compactCounterSql(source, temporal, "numberValue", null, 60000, strict,
    makeSchema([["timestamp", "TIMESTAMP_NS"], ["numberValue", "DOUBLE"]])), source);
});

test("strict summaries retain interpolation, input row cost and hidden continuity failures", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const run = (data: unknown[][], count = data.length) => buildBoundaryCounterDeltaResponse(
    { data, raw: { count } }, "select", { from: at(0), to: at(120000) },
    resolveTemporalStrategy(rawSchema, "timestamp"), "numberValue", "uom", 60000,
    "new-value", null, { maxGapMs: 30000, rollover: 100000000 }, true,
  );
  const first = [0, "kWh", 0, 45000, 99999995, 99999995, 3, 3, 99999995, 99999995, 25000, 0, null, 0];
  const next = [60000, "kWh", 75000, 95000, 69, 69, 2, 2, 69, 69, 20000, 0, null, 0];
  const end = [120000, "kWh", 120000, 120000, 69, 69, 1, 1, 69, 69, 0, 0, null, 0];
  const result = run([first, next, end]);
  assert.equal(result.raw["count"], 6);
  assert.deepEqual(result.data, [[at(0), 37, "kWh"], [at(60000), 37, "kWh"]]);
  const wrap = [0, "kWh", 0, 45000, 99999995, 69, 4, 4, 69, 99999995, 20000, 1, 99999926, 0];
  assert.deepEqual(run([wrap, next, end]).data, [[at(0), 74, "kWh"], [at(60000), 0, "kWh"]]);
  const afterBreak = [[at(60000), 0, "kWh"]];
  assert.deepEqual(run([[...wrap.slice(0, 10), 30001, 1, 99999926, 0], next, end]).data, afterBreak);
  assert.deepEqual(run([[...wrap.slice(0, 11), 2, 12, 0], next, end]).data, afterBreak);
  assert.throws(() => run([first, next], 3), { status: 503 });
  assert.throws(() => run([[...first.slice(0, 13), 1]]), { status: 422 });
  assert.throws(() => run([first, [60000, "Wh", ...next.slice(2)]]), { status: 422 });
  assert.throws(() => run([[...first.slice(0, 7), 2, ...first.slice(8)]]), { status: 422 });
});

test("QuestDB strict summaries match individual readings including failures", {
  skip: !process.env["HISTORY_TEST_QUESTDB"],
}, async () => {
  const url = new URL("/exec", process.env["HISTORY_TEST_QUESTDB"]!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  const temporal = resolveTemporalStrategy(rawSchema, "timestamp");
  const limits = { maxGapMs: 30000, rollover: 100000000 };
  const epoch = Date.UTC(2026, 0, 1);
  const range = { from: new Date(epoch).toISOString(), to: new Date(epoch + 120000).toISOString() };
  type Reading = [number, number | null, string?];
  const normal: Reading[] = [[0, 1], [20, 12], [40, 24], [60, 26], [80, 40], [100, 45], [120, 49]];
  async function compare(readings: Reading[], unit: string | null = "uom") {
    const source = readings.map(([sec, value, uom = "kWh"]) =>
      `SELECT cast(${(epoch + sec * 1000) * 1000}L as timestamp) timestamp,
       cast(${value} as double) numberValue, '${uom}' uom`).join(" UNION ALL ");
    async function read(sql: string) {
      url.searchParams.set("query", sql);
      const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
      assert.equal(response.status, 200);
      const { dataset, ...raw } = await response.json() as { dataset: unknown[][]; count: number };
      try {
        const result = buildBoundaryCounterDeltaResponse({ data: dataset, raw }, sql, range, temporal,
          "numberValue", unit, 60000, "new-value", null, limits, sql !== source);
        assert.equal(result.raw["count"], readings.length);
        return result.data;
      } catch (error) {
        if (error instanceof HttpError && error.status === 422) return error.status;
        throw error;
      }
    }
    const compact = compactCounterSql(source, temporal, "numberValue", unit, 60000, limits, rawSchema);
    assert.notEqual(source, compact);
    assert.deepEqual(await read(compact), await read(source));
  }
  await compare(normal);
  await compare([...normal].reverse(), null);
  await compare([[0, 99999995], [20, 69], [40, 69], [60, 69]]);
  await compare([[0, 99999995], [20, 99999995], [45, 99999995], [75, 69], [95, 69], [120, 69]]);
  await compare([[0, 1], [40, 24], ...normal.slice(3)]);
  await compare([[0, 1], [20, 23], [30, 4], [40, 12], [60, 30]]);
  await compare([[0, 1], [0, 2], ...normal.slice(1)]);
  await compare([[0, 1], [20, 3, "Wh"], ...normal.slice(2)]);
  for (const bad of [null, -1, 100000000]) await compare([[0, 1], [20, bad], ...normal.slice(2)]);
});

const batchSchema = makeSchema([
  ["timestamp", "TIMESTAMP"], ["numberValue", "DOUBLE"], ["uom"], ["fullTopic"], ["objectId"],
]);
const batchClock = resolveTemporalStrategy(batchSchema, "timestamp");
const batchRange = { from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:02:00.000Z" };
function meter(id: string) {
  const topic = `enterprise/site/area/line/panel/equipment/${id}/energy`;
  return { topic, path: parseUnsPath(topic), metric: "numberValue", unit: "uom" };
}

test("strict counter groups share one bounded read and preserve topic order and empty results", async () => {
  const meters = Array.from({ length: 10 }, (_, i) => meter(String(i)));
  let calls = 0;
  const reads = planCounterReads("meters", meters, batchRange, batchClock, 60000, batchSchema, async sql => {
    calls++;
    assert.match(sql, /PARTITION BY __meter ORDER BY ts/);
    const data = meters.filter(m => sql.includes("'" + m.topic + "'") && m !== meters[2])
      .reverse().map(m => [m.topic, ...Array(14).fill(m.path.objectId)]);
    return { data, raw: { count: data.length } };
  });
  assert.equal(calls, 0);
  const responses = await Promise.all(meters.map(m => reads.get(m.topic)!.read()));
  assert.equal(calls, 2);
  responses.forEach(({ data, raw }, i) => {
    assert.deepEqual(data, i === 2 ? [] : [Array(14).fill(String(i))]);
    assert.equal(raw["count"], data.length);
  });
});

test("incompatible columns, overlapping paths and unsupported types keep single reads", () => {
  const a = meter("a"), b = meter("b");
  const plan = (other: typeof b, schema = batchSchema) => planCounterReads(
    "meters", [a, other], batchRange, batchClock, 60000, schema, async () => assert.fail(),
  );
  assert.equal(plan({ ...b, metric: "other" }).size, 0);
  assert.equal(plan({ ...b, unit: "other" }).size, 0);
  assert.equal(plan(a).size, 0);
  assert.equal(plan({ ...b, path: { ...b.path, captureSessionId: "test" } }).size, 0);
  assert.equal(plan(b, makeSchema([["timestamp", "TIMESTAMP"], ["numberValue", "LONG"], ["fullTopic"]])).size, 0);
  assert.equal(plan(b, makeSchema([["timestamp", "TIMESTAMP"], ["numberValue", "DOUBLE"], ["attribute"]])).size, 0);
  assert.equal(plan(meter("x".repeat(15000))).size, 0);
});

test("invalid or incomplete counter groups fail together without replaying the SQL", async () => {
  const a = meter("a"), b = meter("b");
  for (const data of [[], [[a.topic]], [["unrequested", ...Array(14).fill(0)]]]) {
    let calls = 0;
    const reads = planCounterReads("meters", [a, b], batchRange, batchClock, 60000, batchSchema, async () => {
      calls++;
      return { data, raw: { count: 1 } };
    });
    for (const read of reads.values()) await assert.rejects(read.read(), { status: 503 });
    assert.equal(calls, 1);
  }
});

test("QuestDB grouped deltas isolate simultaneous counters and prefer fullTopic over legacy paths", {
  skip: !process.env["HISTORY_TEST_QUESTDB"],
}, async () => {
  const url = new URL("/exec", process.env["HISTORY_TEST_QUESTDB"]!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  const a = meter("a"), b = meter("b");
  const sample = (second: number, id: string, value: number, topic: string | null) =>
    `SELECT cast(${(Date.parse(batchRange.from) + second * 1000) * 1000}L as timestamp) timestamp,
     cast(${value} as double) numberValue, 'kWh' uom, '${id}' objectId,
     cast(${topic ? escapeLiteral(topic) : "null"} as varchar) fullTopic`;
  const source = [
    sample(0, "a", 99999995, a.topic), sample(0, "b", 100, b.topic),
    sample(30, "a", 888, meter("unrequested").topic),
    sample(60, "a", 69, null), sample(60, "a", 110, b.topic),
    sample(120, "b", 75, a.topic), sample(120, "b", 122, null),
  ].join(" UNION ALL ");
  const reads = planCounterReads("meters", [a, b], batchRange, batchClock, 60000, batchSchema, async sql => {
    url.searchParams.set("query", sql.replace('"meters"', "(" + source + ")"));
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
    const { dataset, ...raw } = await response.json() as { dataset: unknown[][]; count: number; error?: string };
    assert.equal(response.status, 200, raw.error);
    return { data: dataset, raw };
  });
  for (const m of [a, b]) {
    const read = reads.get(m.topic)!;
    const result = buildBoundaryCounterDeltaResponse(await read.read(), read.sql, batchRange, batchClock,
      "numberValue", "uom", 60000, "new-value", null,
      m === a ? { maxGapMs: 60000, rollover: 100000000 } : { maxGapMs: 60000 }, true);
    assert.equal(result.raw["count"], 3);
    assert.deepEqual(result.data, [
      [batchRange.from, m === a ? 74 : 10, "kWh"],
      ["2026-01-01T00:01:00.000Z", m === a ? 6 : 12, "kWh"],
    ]);
  }
});

test("boundary-only counter quality separates interior gaps from resets and missing edges", () => {
  const at = (seconds: number) => new Date(seconds * 1000).toISOString();
  const run = (pairs: [number, number][], gapCheck: "continuous" | "boundaries" = "boundaries") =>
    buildBoundaryCounterDeltaResponse(
      {data: pairs.map(([s,v]) => [at(s), v, "kWh"]), raw: {
        columns: [{name:"timestamp",type:"TIMESTAMP"},{name:"numberValue",type:"DOUBLE"},{name:"uom",type:"STRING"}],
        count: pairs.length,
      }}, "select", {from: at(0), to: at(1800)}, resolveTemporalStrategy(rawSchema, "timestamp"),
      "numberValue", "uom", 900000, "new-value", null, { maxGapMs: 90000, rollover: 100000000, gapCheck },
    ).data;
  const inside: [number,number][] = [[0,0],[780,780],[893,893],[899,899],[904,904]];
  assert.deepEqual(run(inside,"continuous"), []);
  assert.deepEqual(run(inside), [[at(0),900,"kWh"]]);
  assert.deepEqual(run([[0,0],[855,855],[945,945],[1800,1800]]), [[at(0),900,"kWh"],[at(900),900,"kWh"]]);
  assert.deepEqual(run([[0,0],[855,855],[946,946],[1800,1800]]), []);
  assert.deepEqual(run([[0,0],[768,768],[906,906],[1800,1800]]), []);
  assert.deepEqual(run([[0,100],[400,500],[550,1],[900,600],[1800,602]]), [[at(900),2,"kWh"]]);
  assert.deepEqual(run([[0,99999995],[420,99999999],[425,1],[900,69]]), [[at(0),74,"kWh"]]);
  assert.deepEqual(run([[0,99999995],[895,99999995],[905,69],[1800,69]]), [[at(0),37,"kWh"],[at(900),37,"kWh"]]);
  assert.deepEqual(run([[0,1],[870,500],[930,2],[1800,6]]), []);
  assert.deepEqual(run([[0,1],[899,2]]), []);
});

test("compact counter quality rejects hidden resets, preserves rollover and checks boundary interpolation", () => {
  const at = (s: number) => new Date(s*1000).toISOString();
  const run = (rows: number[][]) => buildBoundaryCounterDeltaResponse(
    { data: rows.map(([b,s,e,a,z,n,lo,hi,g,d,drop]) =>
      [b!*1000,"kWh",s!*1000,e!*1000,a,z,n,n,lo,hi,g!*1000,d,drop ?? null,0]), raw: { count: rows.length } },
    "select", { from: at(0), to: at(1800) }, resolveTemporalStrategy(rawSchema, "timestamp"),
    "numberValue","uom",900000,"new-value",null,{ maxGapMs:90000,rollover:100000000,gapCheck:"boundaries" },true,
  ).data;
  const next = [900,900,900,600,600,1,600,600,0,0];
  const end = [1800,1800,1800,602,602,1,602,602,0,0];
  assert.deepEqual(run([[0,0,899,100,599,180,100,599,113,0],next,end]), [[at(0),500,"kWh"],[at(900),2,"kWh"]]);
  assert.deepEqual(run([[0,0,899,100,599,180,1,599,113,1,499],next,end]), [[at(900),2,"kWh"]]);
  assert.deepEqual(run([[0,0,768,1,20,150,1,20,10,0],[900,906,906,50,50,1,50,50,0,0],end]), []);
  assert.deepEqual(run([[0,0,899,99999995,69,150,1,99999999,15,1,99999998],
    [900,900,900,69,69,1,69,69,0,0]]), [[at(0),74,"kWh"]]);
});

test("boundary gap mode requires strict sampled delta and survives per-topic rollover selection", () => {
  const request = {counterGapCheck:"boundaries", counterMaxGapMs:150000, counterRollover:{a:100000000}};
  const limits = parseCounterLimits(request, ["a", "b"], true);
  assert.deepEqual(limits.get("a"), {gapCheck:"boundaries", maxGapMs:150000, rollover:100000000});
  assert.deepEqual(limits.get("b"), {gapCheck:"boundaries", maxGapMs:150000});
  assert.deepEqual(parseCounterLimits({counterGapCheck:"continuous", counterMaxGapMs:"90000"},["a"],true).get("a"),
    {gapCheck:"continuous", maxGapMs:90000});
  for (const counterGapCheck of ["boundary", "", null, true, ["boundaries"]]) {
    assert.throws(() => parseCounterLimits({...request,counterGapCheck},["a"],true),{status:400});
  }
  assert.throws(() => parseCounterLimits({counterGapCheck:"boundaries"},["a"],true),{status:400});
  assert.throws(() => parseCounterLimits(request,["a"],false),{status:400});
  assert.throws(() => parseCounterLimits({...request,counterResetPolicy:"new-value"},["a"],true),{status:400});
});

test("150 s is the full interpolation span; a reset invalidates even a short span", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const run = (pairs: [number,number][]) => buildBoundaryCounterDeltaResponse(
    { data:pairs.map(([ms,v])=>[at(ms),v,"kWh"]), raw:{columns:[
      {name:"timestamp",type:"TIMESTAMP"},{name:"numberValue",type:"DOUBLE"},{name:"uom",type:"STRING"}
    ],count:pairs.length}}, "select", {from:at(0),to:at(1800000)},resolveTemporalStrategy(rawSchema,"timestamp"),
    "numberValue","uom",900000,"new-value",null,parseCounterLimits({
      counterGapCheck:"boundaries",counterMaxGapMs:"150000",counterRollover:"100000000"
    },["a"],true).get("a"),
  ).data;
  for (const gap of [138000,139000,146000,150000]) {
    assert.deepEqual(run([[0,0],[765000,765],[765000+gap,765+gap/1000],[1800000,1800]]),
      [[at(0),900,"kWh"],[at(900000),900,"kWh"]]);
  }
  assert.deepEqual(run([[0,0],[765000,765],[915001,916],[1800000,1800]]),[]);
  assert.deepEqual(run([[0,0],[765000,765],[910000,10],[1800000,1800]]),[]);
  assert.deepEqual(run([[0,100],[50000,101],[780000,102],[810000,0],[900000,110],[1800000,120]]),
    [[at(900000),10,"kWh"]]);
  assert.deepEqual(run([[0,99999995],[900000,69]]),[[at(0),74,"kWh"]]);
});
