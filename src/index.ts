import { parseTrace, readProductTrace } from "./product-trace.js";
import { VirtualReader } from "./virtual-reader.js";
import { readBoundedBase, checkFiveMinuteViews, combinedFiveMinuteSql, type FiveMinutePlan, type FiveMinuteViewState, fiveMinutePlan,
  HISTORIAN_RESPONSE_BUDGET_MS, readWithinHistorianBudget } from "./five-minute-history.js";
import { mapHistoryRequests } from "./history-request-work.js";
import { BackgroundCacheSeed } from "./background-cache-seed.js";
import { BoundedTopicRefresh, topicSubscriptionDelta } from "./bounded-topic-refresh.js";
import { encodeTableLines } from './table-lines-encoding.js';
import { buildDataColumnList, readTableView, tableViewParams } from './table-view.js';
import { rawExportRange, completeRawExportPage, cancelRawExportOnDisconnect } from './raw-export-window.js';
import { BudgetedFallbackRotation } from "./budgeted-fallback-rotation.js";
import { ControllerServiceRegistration } from './controller-service-registration.js';
import { parseBindingConsistency } from "./catchall-helpers.js";
import { RouteOwnerRegistration, routeRegistrationEnvironment } from "./route-owner-registration.js";
import { authorizationStatusForConfig, AuthorizationStatusError } from "./authorization-status.js";
import { authorizeBearer, canInspectRuntime } from "./authorize-bearer.js";
import { resolveQueryConcurrency } from "./query-deployment-budget.js";
import * as apiRequestLogging from "@uns-kit/api/request-log.js";
import { requireSafeRequestLogging } from "./query-diagnostics-prerequisites.js";
import { QueryDiagnostics, QueryWorkloadError } from "./query-diagnostics.js";
import { queryQuestDbHttp, QuestDbQueryError } from "./questdb-http.js";
import { HistoryReadError, readHistory } from "./history-source-diagnostics.js";
import { buildLatestHistorySql, counterCutoff, previousCounterReading, selectArchivedLatest, preserveConcurrentCacheValue, LatestLookupCoordinator, LatestLookupError } from "./latest-value-history.js";
import { HISTORY_SOURCE_COLUMN, HistorySourceError, historyTableRelation, combineHistorySchemas, validateHistoryMappings, assertHistoryTransform, historySourceMetadata, readAvailableHistory, type HistoryTableSource } from "./history-table-source.js";
import { QuestDbMappingCache, QUESTDB_HISTORY_MAPPINGS_QUERY, type QuestDbMappingEntry } from "./questdb-mapping-cache.js";
import {
  AuthClient,
  ProcessWork,
  createApplicationHandoverContract,
  UnsProxyProcess,
  ConfigFile,
  logger,
  mqttChannelParameters,
  registerService,
  resolveMqttChannel,
  ServiceTokenProvider,
  UnsClient,
  type AccessTokenProvider,
  type IApiProxyOptions,
  type MqttChannelConfig,
} from "@uns-kit/core";
import type { UnsEvents } from "@uns-kit/core";
import UnsMqttProxy from "@uns-kit/core/uns-mqtt/uns-mqtt-proxy.js";
import { UnsPacket } from "@uns-kit/core/uns/uns-packet.js";
import { tableColumnsToLastValues } from "./table-packet.js";
import "@uns-kit/api";
import { type UnsProxyProcessWithApi } from "@uns-kit/api";
import { projectExtrasSchema, type ProjectExtras, type DataSourceConfig } from "./config/project.config.extension.js";
import { isHistoryAllowed, isCacheAllowed, resolveTablePrefix, getCacheTopicFilters, matchesTopic } from "./topic-matcher.js";
import { ControllerEntityBindingClient } from "./entity-binding-client.js";
import { EntityLastValueCache } from "./entity-last-value-cache.js";
import {
  assessEntityPlanAccess,
  detectEntityStorageSchema,
  mergeEntityBucketRows,
  mergeEntityHistoryRows,
  parseEntityHistorySelectors,
  planEntityCurrentBindings,
  planEntityHistoryBindings,
  type EntityHistorySelector,
} from "./entity-query-planner.js";
import jwt from "jsonwebtoken";
import type { Algorithm } from "jsonwebtoken";
import { createPublicKey, randomUUID } from "node:crypto";
import { request, gql } from "graphql-request";
import {
  buildBoundaryCounterDeltaResponse,
  compactCounterSql,
  planCounterReads,
  type CounterRead,
  parseCounterLimits,
  buildPathPredicates,
  HttpError as CatchallParameterError,
  captureSessionPredicate,
  parseCaptureSessionId,
  buildEntityBucketPartialSql,
  buildEntityDataSql,
  buildEntitySourceSql,
  computeCounterDeltaValue,
  counterBoundarySourceRange,
  isTopicAllowedByAccessRules,
  isQueryDiagnosticsRequest,
  runtimeInspectionKind,
  resolvePointTimeColumn as resolvePointTimeColumnFromSchema,
  resolveTemporalStrategy as resolveTemporalStrategyFromSchema,
} from "./catchall-helpers.js";

type TimeRange = { from?: string; to?: string; note?: string; toExclusive?: boolean };
type TimeFieldPreference = "auto" | "timestamp" | "interval";
type QuestDbConfig = Omit<ProjectExtras["questdb"], "url" | "username" | "password"> & {
  url: string;
  username: string;
  password: string;
};
type CatchAllConfig = ProjectExtras["catchAll"];
type AggregateMode = "avg" | "min" | "max" | "last" | "sum" | "count";
type HistoryTransformMode = "raw" | "delta";
type CounterResetPolicy = "new-value" | "null";
type TableSchema = {
  columns: Set<string>;
  orderedColumns: string[];
  columnTypes: Map<string, string>;
};
type HistorySamplingInfo =
  | { mode: "summary" }
  | {
      mode: "raw";
      transform: HistoryTransformMode;
      counterResetPolicy?: CounterResetPolicy;
      metricColumn?: string;
      unitColumn?: string | null;
    }
  | {
      mode: "bucketed";
      requestedMaxPoints: number | null;
      bucketMs: number;
      aggregate: AggregateMode;
      transform: HistoryTransformMode;
      counterResetPolicy?: CounterResetPolicy;
      metricColumn: string;
      unitColumn: string | null;
      boundaryMode?: "interpolated";
    };
type QuestDbDependencyHealth = {
  id: "questdb";
  label: "QuestDB";
  state: "healthy" | "degraded";
  healthy: boolean;
  checkedAt: string;
  message?: string;
};
type JwtClaims = jwt.JwtPayload & {
  accessRules?: unknown;
  pathFilter?: unknown;
  scope?: unknown;
  scopes?: unknown;
  permissions?: unknown;
};
type CatchAllAuthConfig = {
  jwksWellKnownUrl?: string | undefined;
  activeKidUrl?: string | undefined;
  algorithms?: Algorithm[] | undefined;
  jwtSecret?: string | undefined;
};
type JwkKey = { kid?: string; kty?: string; n?: string; e?: string; x5c?: string[] };
const QUESTDB_HEALTHCHECK_INTERVAL = 30000;
const DEFAULT_BUCKET_AGGREGATE: AggregateMode = "last";
const DEFAULT_HISTORY_TRANSFORM: HistoryTransformMode = "raw";
const DEFAULT_COUNTER_RESET_POLICY: CounterResetPolicy = "new-value";
const NUMERIC_QUESTDB_TYPES = new Set(["BYTE", "SHORT", "INT", "LONG", "FLOAT", "DOUBLE"]);
const NON_VALUE_COLUMNS = new Set([
  "topic",
  "asset",
  "objectType",
  "objectId",
  "attribute",
  "valueType",
  "uom",
  "unit",
  "time",
  "timestamp",
  "intervalStart",
  "intervalEnd",
  "interval",
]);

requireSafeRequestLogging(apiRequestLogging);
const config = await ConfigFile.loadConfig();
const { authorization: authorizationConfig, questdb, catchAll, lastValueCache: lastValueCacheConfig, dataSources } = parseProjectExtras(config);
const historyReader = catchAll.historyReader === true;
if (historyReader && (config.uns.handover !== false || config.uns.handoverProtocol || config.uns.instanceMode === "handover"
    || catchAll.apiBasePath !== "/history-read" || config.uns.processName === "uns-api-global")) {
  throw new Error("A history reader requires its own process name, /history-read base path and disabled handover.");
}
const verifiedRequestClaims = new WeakMap<object, JwtClaims>();
const { queryBudget, historyRequestConcurrency } = resolveQueryConcurrency(questdb.queryDiagnostics, historyReader);
const queryDiagnostics = new QueryDiagnostics({
  ...questdb.queryDiagnostics,
  ...queryBudget,
  emit: event => {
    const log = { ...event, component: "questdb-query-diagnostics", message: "QuestDB workload diagnostics" };
    if (event["slow"] || event["outcome"] === "failed" || event["outcome"] === "timeout") logger.warn(log);
    else logger.info(log);
  },
});
const apiBasePath = normalizeBasePath(catchAll.apiBasePath ?? "/api/catchall");
const catchAllSwaggerPath = catchAll.swaggerPath ?? "/uns-api-global/general-api/catchall-swagger.json";
const controllerGraphqlUrl = typeof config.uns?.graphql === "string" ? config.uns.graphql.replace(/\/+$/, "") : null;
const controllerRestUrl = typeof config.uns?.rest === "string" ? config.uns.rest.replace(/\/+$/, "") : null;
const authorizationStatus = authorizationStatusForConfig(config,{mode:authorizationConfig.mode,cacheMs:authorizationConfig.statusCacheMs});
if (authorizationConfig.mode === "offline") logger.warn("Standalone HMAC users use offline JWT validation; Controller and service tokens still require live authorization status.");
let legacyAuthClient: Promise<AuthClient | null> | undefined;
const legacyAuthFallback: AccessTokenProvider = {
  async getAccessToken(): Promise<string | undefined> {
    legacyAuthClient ??= AuthClient.create().catch(() => null);
    const client = await legacyAuthClient;
    return client?.getAccessToken();
  },
};
const configuredServiceToken = typeof config.uns?.token === "string" ? config.uns.token : undefined;
const controllerTokenProvider = new ServiceTokenProvider({
  ...(configuredServiceToken ? { configToken: configuredServiceToken } : {}),
  fallback: legacyAuthFallback,
});
const controllerClient = controllerRestUrl
  ? new UnsClient(controllerRestUrl, { tokenProvider: controllerTokenProvider })
  : null;
const entityBindingClient = controllerGraphqlUrl
  ? new ControllerEntityBindingClient({
      graphqlUrl: controllerGraphqlUrl,
      tokenProvider: controllerTokenProvider,
    })
  : null;
const infraChannel = resolveMqttChannel(config.infra as MqttChannelConfig);
const inputChannel = resolveMqttChannel(config.infra as MqttChannelConfig, config.input as MqttChannelConfig | undefined);
const envJwtSecret = process.env["UNS_API_JWT_SECRET"]?.trim();

if (!config.uns?.jwksWellKnownUrl && !envJwtSecret) {
  throw new Error(
    "Missing API auth configuration. Set uns.jwksWellKnownUrl (recommended) or UNS_API_JWT_SECRET.",
  );
}
if (envJwtSecret === "CHANGEME") {
  throw new Error("UNS_API_JWT_SECRET cannot be CHANGEME.");
}
const catchAllAuth: CatchAllAuthConfig = config.uns?.jwksWellKnownUrl
  ? {
      jwksWellKnownUrl: config.uns.jwksWellKnownUrl,
      activeKidUrl: config.uns.kidWellKnownUrl,
      algorithms: ["RS256"],
    }
  : { jwtSecret: envJwtSecret };

const acceptedWork = new ProcessWork();
const backgroundTimers: ReturnType<typeof setInterval>[] = [];
let ownershipPrepared = false;
const statefulMigration = config.uns.handoverProtocol === "correlated-v2";
const unsProxyProcess = new UnsProxyProcess(infraChannel.host, {
  processName: config.uns.processName,
  ...(config.uns.handoverProtocol ? { handoverProtocol: config.uns.handoverProtocol } : {}),
  deferHandoverUntilReady: true,
  handoverShutdown: {
    onRelease: () => {
      ownershipPrepared = false;
      backgroundCacheSeed.pause();
      backgroundTimers.forEach(clearInterval);
      routeOwnerRegistration?.stop();
    },
    drain: async () => {
      await acceptedWork.drain();
      await routeOwnerRegistration?.drain();
    },
    onActivate: async () => {
      ownershipPrepared = true;
      await publishApiGlobalServiceMetadata();
      await controllerServiceRegistration?.refresh();
      await routeOwnerRegistration?.renew();
      startCacheSeed();
    },
  },
  handoverState: {
    contract: createApplicationHandoverContract("data-api-read-cache-v1", JSON.parse(JSON.stringify({ catchAll, dataSources, lastValueCacheConfig }))),
    exportState: () => ({}),
    validateState: validateReadCacheState,
    importState: validateReadCacheState,
  },
  ...mqttChannelParameters(infraChannel),
}) as UnsProxyProcessWithApi;

const apiOptions: IApiProxyOptions = config.uns?.jwksWellKnownUrl
  ? {
      jwks: {
        wellKnownJwksUrl: config.uns.jwksWellKnownUrl,
        ...(config.uns.kidWellKnownUrl !== undefined ? { activeKidUrl: config.uns.kidWellKnownUrl } : {}),
      },
    }
  : {
      jwtSecret: envJwtSecret!,
    };

const apiInput = await unsProxyProcess.createApiProxy("general-api", historyReader ? { ...apiOptions, apiBasePath } : apiOptions);
let latestQuestDbHealth: QuestDbDependencyHealth | null = null;
async function refreshQuestDbHealth(): Promise<QuestDbDependencyHealth> {
  const checkedAt = new Date().toISOString();
  try {
    await queryQuestDb(questdb, "SELECT 1", undefined, "health");
    latestQuestDbHealth = {
      id: "questdb",
      label: "QuestDB",
      state: "healthy",
      healthy: true,
      checkedAt,
    };
  } catch (error) {
    latestQuestDbHealth = {
      id: "questdb",
      label: "QuestDB",
      state: "degraded",
      healthy: false,
      checkedAt,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  return latestQuestDbHealth;
}

async function publishApiGlobalServiceMetadata() {
  const health = latestQuestDbHealth ?? (await refreshQuestDbHealth());
  if (historyReader) return;
  await unsProxyProcess.publishServiceMetadata({
    serviceId: "uns-api-global",
    kind: "core",
    label: "UNS API Global",
    description: "Serves catch-all data APIs, assistant data views, and graphing.",
    capabilities: ["catchall-api", "assistant-data", "graphs"],
    apiRoutes: [
      {
        path: apiBasePath,
        kind: "api-catchall",
        swaggerPath: catchAllSwaggerPath,
      },
      {
        path: `${apiBasePath}/batch/last`,
        kind: "api-route",
      },
      { path: `${apiBasePath}/batch/trace`, kind: "api-route" },
      {
        path: `${apiBasePath}/batch/range`,
        kind: "api-route",
      },
    ],
    extra: {
      dependencies: [health],
      questdbHealth: health,
    },
  });
}

async function registerApiGlobalService(): Promise<void> {
  const rttNode = process.env["RTT_NODE"]?.trim();
  const instanceId = process.env["RTT_INSTANCE_ID"]?.trim();
  if (!rttNode || !instanceId) return;
  if (!controllerClient) {
    throw new Error("Controller-managed UNS API Global requires config.uns.rest for service registration.");
  }

  const registration = await registerService({
    client: controllerClient,
    service: {
      id: "uns-api-global",
      capabilities: ["catchall-api", "assistant-data", "graphs"],
      healthContract: "service-metadata-v1",
      processName: config.uns.processName,
    },
  });
  if (!registration) throw new Error("Missing controller-managed service registration receipt.");
}

const managedService = !!process.env["RTT_NODE"]?.trim() && !!process.env["RTT_INSTANCE_ID"]?.trim();
if (managedService && !controllerClient) throw new Error("Controller-managed UNS API Global requires config.uns.rest for service registration.");
const controllerServiceRegistration = managedService && !historyReader ? new ControllerServiceRegistration(registerApiGlobalService, ready => {
  if (ready) logger.info("Controller-managed service registration confirmed.");
  else logger.warn("Controller-managed service registration unavailable; initialization continues and registration will retry.");
}) : undefined;

async function refreshAndPublishQuestDbHealth() {
  const previousHealthy = latestQuestDbHealth?.healthy;
  const health = await refreshQuestDbHealth();
  await publishApiGlobalServiceMetadata();
  if (previousHealthy !== health.healthy) {
    const suffix = health.message ? ` (${health.message})` : "";
    logger.info(`QuestDB dependency health is ${health.state}${suffix}.`);
  }
}

const swaggerDoc = {
  openapi: "3.0.0",
  info: {
    title: "Catch-all UNS data API",
    version: "1.0.0",
    description: catchAll.description ?? "Catch-all UNS data API",
  },
  paths: {
    [`${apiBasePath}/diagnostics/queries`]: {
      get: {
        summary: "Inspect active and recent QuestDB queries",
        description: "Administrator only. Safe caller IDs, request/query correlation, fingerprints, workload limits and cache counters. No SQL, topics, credentials or parameters are exposed.",
        tags: ["Diagnostics"], security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Bounded process-local diagnostic snapshot" }, "401": { description: "Authentication required" }, "403": { description: "Administrator role required" } },
      },
    },
    [`${apiBasePath}/{topicPath}`]: {
      get: {
        summary: catchAll.description ?? "Catch-all UNS data API",
        tags: [catchAll.swaggerTag ?? "CatchAll"],
        parameters: [
          {
            name: "topicPath",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Full attribute topic path",
          },
          {
            name: "x-uns-history-timeout-ms", in: "header", required: false,
            schema: { type: "integer", minimum: 1, maximum: 9999 },
            description: "Administrator only. Limits this sampled request from the first data SQL dispatch. Expiry returns 503. Omit on the next request to use the normal deadline.",
          },
          {
            name: "sessionId", in: "query", required: false,
            schema: {type: "string", maxLength: 128},
            description: "Exact Capture session restriction, applied with topic and time before limits or sampling. Requires sessionId in the history schema.",
          },
          {
            name: "table",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Explicit single-table override. Omit to combine compatible retained controller history mappings.",
          },
          {
            name: "from",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: `ISO start time (default: last ${questdb.defaultLookbackHours}h)`,
          },
          {
            name: "to",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "ISO end time (default: now)",
          },
          {
            name: "timeField",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["auto", "timestamp", "interval"] },
            description: "Time filter mode: auto (default), timestamp, or interval",
          },
          {
            name: "limit",
            in: "query",
            required: false,
            schema: { type: "number" },
            description: `Raw row limit (default ${questdb.defaultLimit}, max ${questdb.maxLimit}); exportWindow=half-open supports bounded complete Raw exports`,
          },
          ...tableViewParams.map(({name,type,description}) => ({name, in: "query", required: false, schema: {type}, description})),
          {
            name: "exportWindow", in: "query", required: false,
            schema: { type: "string", enum: ["half-open"] },
            description: "Raw export opt-in: from inclusive, to exclusive, timestamp mode, dedupe=false. Explicit UTC bounds retain fractional precision. Response proves half-open semantics and uses one-row lookahead for exact truncation. All normal query/scan/byte/time limits remain enforced.",
          },
          {
            name: "maxPoints",
            in: "query",
            required: false,
            schema: { type: "integer" },
            description: "Return sampled buckets capped to this number of points. Requires explicit from and to.",
          },
          { name: "envelope", in: "query", required: false, schema: { type: "boolean" },
            description: "Append bucketMin and bucketMax to sampled numeric point history." },
          {
            name: "bucketMs",
            in: "query",
            required: false,
            schema: { type: "integer" },
            description: "Return sampled buckets with this bucket width in milliseconds.",
          },
          {
            name: "aggregate",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["avg", "min", "max", "last", "sum", "count"] },
            description: "Bucket aggregate for sampled responses (default: last).",
          },
          {
            name: "transform",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["raw", "delta"] },
            description: "History transform: raw rows (default) or query-time counter delta.",
          },
          {
            name: "counterMaxGapMs", in: "query", schema: { type: "integer", minimum: 1 },
            description: "Maximum gap in milliseconds for sampled delta. Unexplained resets always invalidate the bucket.",
          },
          {
            name: "counterGapCheck", in: "query", schema: { type: "string", enum: ["continuous", "boundaries"] },
            description: "Requires counterMaxGapMs. Check all gaps (continuous, default) or only the spans used to interpolate bucket boundaries (boundaries).",
          },
          {
            name: "counterRollover", in: "query", schema: { type: "number" },
            description: "Exclusive register modulus. Requires counterMaxGapMs. Accepts wraps of at most 0.01% of modulus.",
          },
          {
            name: "counterResetPolicy",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["new-value", "null"] },
            description: "Counter reset handling for transform=delta. new-value treats a negative step as the new counter value; null skips reset rows.",
          },
          {
            name: "column",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Numeric QuestDB column to sample when the table contains multiple numeric columns.",
          },
          {
            name: "summaryOnly",
            in: "query",
            required: false,
            schema: { type: "boolean" },
            description: "Return aggregates instead of rows",
          },
          {
            name: "dedupe",
            in: "query",
            required: false,
            schema: { type: "boolean" },
            description: "Return only latest row per interval (default true, default false for transform=delta)",
          },
        ],
        responses: {
          "200": { description: "OK" },
          "400": { description: "Bad Request" },
          "401": { description: "Unauthorized" },
          "403": { description: "Forbidden" },
          "413": { description: "Payload Too Large" },
        },
      },
    },
    [`${apiBasePath}/batch/last`]: {
      post: {
        summary: "Batch last values — current/latest value for topics or stable entities",
        description:
          "Returns the most recent known value per topic or stable entity attribute from the MQTT last-value cache " +
          "with on-demand recovery from QuestDB for up to 20 missing history-enabled topics per request. Full startup preload is opt-in. Equal-time conflicting payloads return a per-item 409; dependency failures return 503. " +
          "Entity selectors resolve their current authorized topic binding before data access. " +
          "Ideal for dashboards, asset snapshot views, and status panels. " +
          "Internally calls POST /api/catchall/batch with mode=last.",
        tags: [catchAll.swaggerTag ?? "CatchAll"],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                anyOf: [
                  { required: ["topics"] },
                  { required: ["entitySelectors"] },
                ],
                properties: {
                  topics: {
                    type: "array",
                    items: { type: "string" },
                    description: "Full attribute topic paths (max 500)",
                  },
                  entitySelectors: {
                    type: "array",
                    maxItems: 50,
                    description: "Stable Asset identity plus a concrete attribute path relative to that Asset.",
                    items: {
                      type: "object",
                      required: ["stableEntityId", "attributePath"],
                      properties: {
                        stableEntityId: { type: "string", format: "uuid" },
                        attributePath: { type: "string", example: "equipment/main/temperature" },
                      },
                    },
                  },
                  bindingConsistency: {type:"string",enum:["cached","current"],default:"cached",description:"Current bypasses cached/stale entity binding plans and acknowledges controller authority."},
                  transform: {
                    type: "string",
                    enum: ["raw", "delta"],
                    description: "Optional last-value transform. delta recovers the previous reading for a first live counter sample from allowed history, strictly before its event time. Missing baselines return null.",
                  },
                  counterResetPolicy: {
                    type: "string",
                    enum: ["new-value", "null"],
                    description: "Counter reset handling for transform=delta",
                  },
                },
              },
              example: {
                entitySelectors: [{
                  stableEntityId: "11111111-1111-4111-8111-111111111111",
                  attributePath: "equipment/main/temperature",
                }],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Last value per topic",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    results: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          topic: { type: "string" },
                          value: { description: "Scalar value for data attributes (number or string), null for table attributes" },
                          values: {
                            type: "object",
                            description: "Unified values map — data: { value: 900.2 }, table: { batchId: '...', event: 'ENTERED', ... }",
                          },
                          uom: { type: "string", nullable: true },
                          timestamp: { type: "string", nullable: true, description: "ISO timestamp of the last known value" },
                          dataGroup: { type: "string", nullable: true },
                          ageMs: { type: "number", nullable: true, description: "Milliseconds since last MQTT update" },
                          source: { type: "string", enum: ["cache", "questdb", "miss"], description: "cache = value available, questdb = lazy latest-row fallback, miss = no data yet" },
                          error: { type: "string", description: "Per-item recovery/conflict error, absent on success" },
                          status: { type: "integer", description: "Per-item failure status, absent on success" },
                          history: { type: "object", description: "Archived candidate/selected tables and latest tie policy; retained on cache hits seeded from QuestDB" },
                          counter: {
                            type: "object",
                            nullable: true,
                            description: "Derived adjacent counter metadata for numeric data attributes. absoluteValue remains the source-of-truth counter state; delta is null until a previous state is known.",
                            properties: {
                              absoluteValue: { type: "number" },
                              previousValue: { type: "number", nullable: true },
                              previousTimestamp: { type: "string", nullable: true },
                              delta: { type: "number", nullable: true },
                              reset: { type: "boolean" },
                              resetPolicy: { type: "string", enum: ["new-value", "null"] },
                            },
                          },
                        },
                      },
                    },
                    entityResults: {
                      type: "array",
                      description: "Identity-addressed results with the selected physical topic and binding revision.",
                      items: {
                        type: "object",
                        properties: {
                          stableEntityId: { type: "string", format: "uuid" },
                          attributePath: { type: "string" },
                          status: { type: "string", enum: ["resolved", "not-found"] },
                          topic: { type: "string", nullable: true },
                          bindingRevision: { type: "string", nullable: true },
                          value: { nullable: true },
                          values: { type: "object", nullable: true },
                          timestamp: { type: "string", nullable: true },
                          source: { type: "string", enum: ["cache", "questdb", "miss"] },
                        },
                      },
                    },
                    stats: {
                      type: "object",
                      properties: {
                        requested: { type: "integer" },
                        hits: { type: "integer" },
                        misses: { type: "integer" },
                        cacheSize: { type: "integer", description: "Total entries in the last-value cache" },
                      },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "Bad Request (empty topics array)" },
          "401": { description: "Unauthorized" },
        },
      },
    },
    [`${apiBasePath}/batch/trace`]: {
      post: {
        summary: "Product timeline, links or current details",
        description: "Latest revisions within the selected production event topics and half-open time window. Only confirmed complete transformations produce links. Check issues for incomplete or unverified operations.",
        tags: [catchAll.swaggerTag ?? "CatchAll"],
        requestBody: { required: true, content: { "application/json": { schema: {
          type: "object", additionalProperties: false, required: ["source","topics","productIds","from","to"],
          properties: {
            details: { type: "boolean", enum: [true], description: "For one confirmed product, return current authorized virtual sections instead of the timeline." },
            source: { type: "string" },
            topics: { type: "array", minItems: 1, maxItems: 32, items: { type: "string" } },
            productType: { type: "string", description: "Scope the product IDs to a type. Omit for discovery, then follow each link with its own type." },
            productIds: { type: "array", minItems: 1, maxItems: 128, items: { type: "string" } },
            from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" },
          },
        } } } },
        responses: {
          "200": { description: "Products with timeline, upstream, downstream and issues." },
          "400": { description: "Invalid request or time window." },
          "401": { description: "Authentication required." },
          "403": { description: "History access required for every topic." },
          "409": { description: "Missing mapping or conflicting production history." },
          "413": { description: "History limits exceeded. Narrow the request." },
          "503": { description: "History unavailable." },
        },
      },
    },
    [`${apiBasePath}/batch/range`]: {
      post: {
        summary: "Batch history — historical time-series data for multiple topics from QuestDB",
        description:
          "Runs parallel QuestDB queries for each requested topic and returns per-topic " +
          "result rows. Supports all the same parameters as the single-topic GET endpoint " +
          "(from, to, limit, dedupe, summaryOnly, transform). Ideal for multi-attribute comparison " +
          "charts, reports, and data export. " +
          "Internally calls POST /api/catchall/batch with mode=range.",
        tags: [catchAll.swaggerTag ?? "CatchAll"],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                anyOf: [
                  { required: ["topics"] },
                  { required: ["entitySelectors"] },
                ],
                properties: {
                  topics: {
                    type: "array",
                    items: { type: "string" },
                    description: "Full attribute topic paths (max 500)",
                  },
                  entitySelectors: {
                    type: "array",
                    maxItems: 50,
                    description:
                      "Stable Asset identity plus a concrete attribute path relative to that Asset. " +
                      "Raw and sampled history are resolved over every authorized historical topic interval. " +
                      "Sampled aggregates are merged across binding changes without treating a moved path as a new series.",
                    items: {
                      type: "object",
                      required: ["stableEntityId", "attributePath"],
                      properties: {
                        stableEntityId: { type: "string", format: "uuid" },
                        attributePath: {
                          type: "string",
                          example: "equipment/main/temperature",
                        },
                      },
                    },
                  },
                  bindingConsistency: {type:"string",enum:["cached","current"],default:"cached",description:"Current resolves entity intervals from the controller for this request and fails instead of using a cached/stale binding. Required by saved identity history views."},
                  sessionId: { type: "string", maxLength: 128, description: "Exact Capture session restriction with explicit topics. Not supported for entitySelectors or latest-value mode; requires a sessionId history column." },
                  from: { type: "string", description: `ISO start time (default: last ${questdb.defaultLookbackHours}h)` },
                  to: { type: "string", description: "ISO end time (default: now)" },
                  limit: { type: "integer", description: `Raw row limit per topic (default ${questdb.defaultLimit}, max ${questdb.maxLimit})` },
                  maxPoints: { type: "integer", description: "Return sampled buckets capped to this number of points. Requires explicit from and to." },
                  bucketMs: { type: "integer", description: "Return sampled buckets with this bucket width in milliseconds." },
                  aggregate: {
                    type: "string",
                    enum: ["avg", "min", "max", "last", "sum", "count"],
                    description: "Bucket aggregate for sampled responses (default: last)",
                  },
                  transform: {
                    type: "string",
                    enum: ["raw", "delta"],
                    description: "History transform: raw rows (default) or query-time counter delta",
                  },
                  counterResetPolicy: {
                    type: "string",
                    enum: ["new-value", "null"],
                    description: "Counter reset handling for transform=delta",
                  },
                  counterMaxGapMs: { type: "integer", minimum: 1, description: "Maximum gap in milliseconds for sampled delta. Unexplained resets always invalidate the bucket. Do not combine with counterResetPolicy." },
                  counterGapCheck: { type: "string", enum: ["continuous", "boundaries"], description: "Requires counterMaxGapMs. Check all gaps (continuous, default) or only the spans used to interpolate bucket boundaries (boundaries)." },
                  counterRollover: { oneOf: [{ type: "number" }, { type: "object", additionalProperties: { type: "number" } }], description: "Positive modulus or map keyed by requested topic. Requires counterMaxGapMs. Maximum wrap step 0.01%." },
                  column: { type: "string", description: "Numeric QuestDB column to sample when the table contains multiple numeric columns" },
                  dedupe: { type: "boolean", description: "Deduplicate rows per interval (default true, default false for transform=delta)" },
                  summaryOnly: { type: "boolean", description: "Return aggregates instead of rows" },
                },
              },
              example: {
                entitySelectors: [
                  {
                    stableEntityId: "11111111-1111-4111-8111-111111111111",
                    attributePath: "equipment/main/temperature",
                  },
                ],
                from: "2026-04-09T06:00:00Z",
                to: "2026-04-09T07:00:00Z",
                limit: 500,
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Per-topic historical data",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    results: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          topic: { type: "string" },
                          error: { type: "string", nullable: true, description: "Error message if this topic's query failed" },
                          data: { type: "array", description: "QuestDB result rows (array-of-arrays matching column order)" },
                          stats: {
                            type: "object",
                            properties: {
                              table: { type: "string" },
                              rowCount: { type: "integer" },
                              truncated: { type: "boolean" },
                              from: { type: "string" },
                              to: { type: "string" },
                            },
                          },
                        },
                      },
                    },
                    stats: {
                      type: "object",
                      properties: {
                        requested: { type: "integer" },
                        succeeded: { type: "integer" },
                        failed: { type: "integer" },
                        from: { type: "string" },
                        to: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "Bad Request (empty topics, invalid params)" },
          "401": { description: "Unauthorized" },
          "403": { description: "Forbidden (topic not in dataSources)" },
        },
      },
    },
  },
};

const catchAllRegistrationOptions: Parameters<typeof apiInput.registerCatchAll>[1] = {
  apiDescription: catchAll.description ?? "Catch-all UNS data API",
  apiBasePath,
  swaggerPath: catchAllSwaggerPath,
  swaggerDoc,
  tags: [catchAll.swaggerTag ?? "CatchAll"],
  queryParams: [
    {name: "sessionId", type: "string", required: false, description: "Exact Capture session restriction; requires sessionId in the history schema."},
    {
      name: "table",
      type: "string",
      required: false,
      description: "Explicit single-table override. Omit to combine compatible retained controller history mappings.",
    },
    {
      name: "from",
      type: "string",
      required: false,
      description: `ISO start time (default: last ${questdb.defaultLookbackHours}h)`,
    },
    { name: "to", type: "string", required: false, description: "ISO end time (default: now)" },
    {
      name: "timeField",
      type: "string",
      required: false,
      description: "Time filter mode: auto (default), timestamp, or interval",
    },
    {
      name: "limit",
      type: "number",
      required: false,
      description: `Raw row limit (default ${questdb.defaultLimit}, max ${questdb.maxLimit}); exportWindow=half-open supports bounded complete Raw exports`,
    },
    ...tableViewParams.map(param => ({...param, required: false})),
    {
      name: "exportWindow", type: "string", required: false,
      description: "half-open: complete Raw window reads with exclusive To and precise UTC bounds; requires dedupe=false. Existing limits remain enforced.",
    },
    {
      name: "maxPoints",
      type: "number",
      required: false,
      description: "Return sampled buckets capped to this number of points. Requires explicit from and to.",
    },
    { name: "envelope", type: "boolean", required: false, description: "Include minimum and maximum in each sampled numeric bucket." },
    {
      name: "bucketMs",
      type: "number",
      required: false,
      description: "Return sampled buckets with this bucket width in milliseconds.",
    },
    {
      name: "aggregate",
      type: "string",
      required: false,
      description: "Bucket aggregate for sampled responses: avg, min, max, last, sum, or count.",
    },
    {
      name: "transform",
      type: "string",
      required: false,
      description: "History transform: raw rows (default) or query-time counter delta.",
    },
    {
      name: "counterResetPolicy",
      type: "string",
      required: false,
      description: "Counter reset handling for transform=delta: new-value or null.",
    },
    {
      name: "column",
      type: "string",
      required: false,
      description: "Numeric QuestDB column to sample when the table contains multiple numeric columns.",
    },
    { name: "summaryOnly", type: "boolean", required: false, description: "Return aggregates instead of rows" },
    { name: "dedupe", type: "boolean", required: false, description: "Return only latest row per interval (default true, default false for transform=delta)" },
  ],
};

const catchAllTopicFilters = Array.from(
  new Set(
    dataSources
      .filter((dataSource) => dataSource.history)
      .map((dataSource) => dataSource.topic.trim())
      .filter(Boolean),
  ),
);

// A reader needs an SDK route receipt, but must never advertise itself as
// the ordinary catch-all owner for the service's data sources.
const registrationFilters = historyReader
  ? [`uns-infra/${config.uns.processName}/history-reader-route`]
  : (catchAllTopicFilters.length ? catchAllTopicFilters : ["#"]);

const routeEnvironment = routeRegistrationEnvironment(process.env);
// Legacy launchers never opt into source resolution. Once enabled, a failed
// resolution must not be interpreted as a cache miss or a QuestDB lookup.
const virtualReader = VirtualReader.forLaunch(
  process.env["UNS_VIRTUAL_READ_PROTOCOL"], routeEnvironment,
  () => controllerTokenProvider.getAccessToken(), questdb.maxResponseBytes,
);
type VirtualSources = Awaited<ReturnType<VirtualReader["resolve"]>>;
const routeOwnerRegistration = routeEnvironment ? new RouteOwnerRegistration({ ...routeEnvironment,
  active: () => !statefulMigration || ownershipPrepared,
  processName: config.uns.processName,
  onState: ready => {
    if (ready) logger.info("Runtime route ownership registered with the owning controller.");
    else logger.warn("Runtime route ownership registration unavailable; retrying in the background.");
  },
  onReady: async () => {
    for (const filter of registrationFilters) await apiInput.registerCatchAll(filter, catchAllRegistrationOptions);
  },
}) : undefined;
apiInput.event.on("unsProxyProducedApiCatchAll", event => {
  try { routeOwnerRegistration?.observe(event.producedCatchall); }
  catch { logger.warn("Route ownership registration received inconsistent runtime origins."); }
});

for (const topicFilter of registrationFilters) {
  await apiInput.registerCatchAll(topicFilter, catchAllRegistrationOptions);
}

if (!statefulMigration) {
  await publishApiGlobalServiceMetadata();
  await controllerServiceRegistration?.refresh();
}

backgroundTimers.push(setInterval(() => {
  if (!unsProxyProcess.isActive()) return;
  void acceptedWork.track(Promise.all([
    controllerServiceRegistration?.refresh(),
    refreshAndPublishQuestDbHealth().catch(() => logger.warn("QuestDB dependency health refresh failed.")),
  ]));
}, QUESTDB_HEALTHCHECK_INTERVAL));

apiInput.event.on("apiGetEvent", async (event: UnsEvents["apiGetEvent"]) => {
  const { req, res } = event;
  const middlewareId = (req as unknown as Record<symbol, unknown>)[Symbol.for("uns.http.request-id")];
  const requestId = typeof middlewareId === "string" ? middlewareId : randomUUID();
  res.setHeader("x-request-id", requestId);

  const pathForDiagnostics = normalizeRequestPath(req.path ?? "");
  const operation = isBatchRequest(req) ? (resolveBatchMode(req, req.body) === "range" ? "batch-range" : "batch-last")
    : isQueryDiagnosticsRequest(pathForDiagnostics, apiBasePath) ? "query-diagnostics"
    : isSwaggerDefinitionRequest(pathForDiagnostics, catchAll.swaggerPath) ? "swagger" : "history";
  const handle = () => queryDiagnostics.runRequest(requestId, operation, () => handleApiRequest(event, requestId));
  // This service's GET/HEAD handlers and POST batch endpoints only read data.
  // Declare that work explicitly: a disconnected reader must settle its SQL
  // work before migration, but cannot leave an uncertain external write.
  const method = String((req as { method?: unknown }).method ?? "").toUpperCase();
  if (method === "GET" || method === "HEAD" || isBatchRequest(req)) {
    await apiInput.runReadOnlyRequest(res, handle);
  } else {
    await handle();
  }
});

async function handleApiRequest(event: UnsEvents["apiGetEvent"], requestId: string): Promise<void> {
  const { req, res } = event;
  const historyStartedAt = performance.now();
  let historyCancellation: ReturnType<typeof cancelRawExportOnDisconnect> | undefined;
  let historianBudget: AbortSignal | undefined;
  let timeoutMs: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const adminDeadline = new AbortController();
  const dataQuery = (sql: string, signal?: AbortSignal) =>
    queryQuestDbHttp(queryDiagnostics, questdb, sql, "history", signal, () => {
      res.setHeader("x-uns-history-execution", "started");
      if (timeoutMs !== undefined && timer === undefined) {
        timer = setTimeout(() => adminDeadline.abort(), timeoutMs);
      }
    });
  try {
    if (isBatchRequest(req)) {
      // Only the explicit range route is historical. The generic batch route
      // defaults to latest and can also select a mode in its request body.
      if (historyReader && batchPath(req) !== `${apiBasePath}/batch/range`) {
        res.status(404).end();
        return;
      }
      if (batchPath(req) === `${apiBasePath}/batch/trace`) {
        const rules = await resolveCatchAllAccessRules(req, catchAllAuth);
        const scope = parseTrace(req.body);
        for (const topic of scope.topics) {
          validateCatchAllTopicAccess(topic, rules);
          if (!isHistoryAllowed(dataSources, topic)) throw new HttpError(403, "History disabled for this topic.");
        }
        const { from, to } = normalizeRange(scope.from, scope.to, questdb);
        const { signal } = historyCancellation = cancelRawExportOnDisconnect(res);
        const result = await readProductTrace({ ...scope, from: from!, to: to! }, {
          canReadMeasurement: topic => isTopicAllowedByAccessRules(topic, rules) && isHistoryAllowed(dataSources, topic),
          maxLimit: questdb.maxLimit, maxScanRows: questdb.maxScanRows, maxResponseBytes: questdb.maxResponseBytes,
          resolve: async topic => {
            const table = resolveTablePrefix(dataSources, topic);
            if (table) return [table];
            return validateHistoryMappings(await resolveHistoryFromController(topic, { controllerGraphqlUrl, tokenProvider: controllerTokenProvider }));
          },
          columns: async table => (await getTableSchema(questdb, table, signal)).columns,
          query: sql => queryQuestDb(questdb, sql, signal),
        });
        if (scope.details) {
          res.setHeader("Cache-Control", "no-store");
          if (result.products.length !== 1) throw new HttpError(409, "Choose a product type.");
          const product = result.products[0];
          if (!product?.timeline.length) throw new HttpError(404, "No confirmed visit in this scope.");
          if (!virtualReader) throw new HttpError(503, "Virtual product reads unavailable.");
          const bearer = extractBearerToken(req.headers["authorization"]) ?? "";
          res.status(200).json(await virtualReader.productDetails(result.source, product.productId, bearer, signal, product.productType));
          return;
        }
        res.status(200).json(result);
        return;
      }
      await handleBatchRequest(req, res, requestId);
      return;
    }
    if (historyReader && (req.method !== "GET" ||
        runtimeInspectionKind(normalizeRequestPath(req.path ?? ""), apiBasePath))) {
      res.status(404).end();
      return;
    }

    const requestPath = normalizeRequestPath(req.path ?? "");
    if (isSwaggerDefinitionRequest(requestPath, catchAll.swaggerPath)) {
      res.status(200).json(swaggerDoc);
      return;
    }

    res.setHeader("x-uns-history-execution", "not-started");
    const bearer = extractBearerToken(req?.headers?.["authorization"]);
    if (!bearer) throw new HttpError(401, "Missing Authorization header");
    const authenticatedClaims = await queryDiagnostics.measureHistoryStage("authentication", () =>
      authorizeBearer(bearer, token => verifyTokenClaims(token, catchAllAuth), authorizationStatus, catchAllAuth));
    queryDiagnostics.authenticate(authenticatedClaims);
    verifiedRequestClaims.set(req, authenticatedClaims);

    if (runtimeInspectionKind(requestPath, apiBasePath)) {
      res.status(404).end();
      return;
    }

    const isQueryDiagnostics = isQueryDiagnosticsRequest(requestPath, apiBasePath);
    if (isQueryDiagnostics) {
      const claims = authenticatedClaims;
      if (!canInspectRuntime(claims)) throw new HttpError(403, "Administrator role required");
      res.status(200).json({ ...queryDiagnostics.snapshot(), authorization: authorizationStatus.snapshot() });
      return;
    }

    const query = extractQueryParams(req);
    const topicFromQuery = String(query?.["topic"] ?? "").trim();
    const topicFromPath = normalizeTopicPath(req.path ?? "", apiBasePath);
    const topic = topicFromQuery || topicFromPath;
    if (!topic) {
      throw new HttpError(400, "Missing required query param: topic");
    }
    await queryDiagnostics.measureHistoryStage("topicAccess", async () => {
      if (!isHistoryAllowed(dataSources, topic)) {
        throw new HttpError(403, `Topic '${topic}' is not configured for history queries in dataSources.`);
      }
      await validateCatchAllAccess(req, topic, catchAllAuth);
    });



    const summaryOnly = toBoolean(query?.["summaryOnly"] ?? query?.["summary"]);
    const limit = clampLimit(query?.["limit"], questdb.defaultLimit, questdb.maxLimit);
    const transform = parseHistoryTransformMode(query?.["transform"]);
    const counterResetPolicy = parseCounterResetPolicy(query?.["counterResetPolicy"] ?? query?.["resetPolicy"]);
    if (summaryOnly && transform !== "raw") {
      throw new HttpError(400, "summaryOnly cannot be combined with transform=delta.");
    }
    const dedupeRequested = query?.["dedupe"] === undefined ? transform !== "delta" : toBoolean(query?.["dedupe"]);
    const timeField = parseTimeFieldPreference(query?.["timeField"]);
    const requestedMaxPoints = parsePositiveIntegerParam(query?.["maxPoints"], "maxPoints");
    const requestedBucketMs = parsePositiveIntegerParam(query?.["bucketMs"], "bucketMs");
    const aggregate = parseAggregateMode(query?.["aggregate"]) ?? DEFAULT_BUCKET_AGGREGATE;
    const requestedMetricColumn = parseOptionalColumnParam(query?.["column"] ?? query?.["metricColumn"], "column");
    const sampledRequested = !summaryOnly && (requestedMaxPoints !== null || requestedBucketMs !== null);
    const limits = parseCounterLimits(query ?? {}, [topic], sampledRequested && transform === "delta");
    const requestedTimeout = req.headers["x-uns-history-timeout-ms"];
    if (requestedTimeout !== undefined) {
      if (!canInspectRuntime(authenticatedClaims)) throw new HttpError(403, "Administrator role required");
      if (req.method !== "GET" || !sampledRequested || !query?.["from"] || !query?.["to"] ||
          typeof requestedTimeout !== "string" || !/^[1-9][0-9]{0,3}$/.test(requestedTimeout)) {
        throw new HttpError(400, "The history timeout requires a sampled range and an integer from 1 to 9999 ms.");
      }
      timeoutMs = Number(requestedTimeout);
    }
    if (
      sampledRequested &&
      requestedMaxPoints !== null &&
      requestedBucketMs === null &&
      (!hasQueryValue(query?.["from"]) || !hasQueryValue(query?.["to"]))
    ) {
      throw new HttpError(400, "Query param maxPoints requires explicit from and to timestamps.");
    }
    const range = normalizeRange(
      query?.["from"],
      query?.["to"],
      questdb,
      sampledRequested ? questdb.maxSampleLookbackHours : undefined,
    );

    const exportRange = rawExportRange(query, range, { summary: summaryOnly, sampled: sampledRequested, transform, dedupe: dedupeRequested, maxLookbackHours: questdb.maxLookbackHours });
    if (exportRange) Object.assign(range, exportRange);
    if (exportRange || sampledRequested || virtualReader) {
      historyCancellation = cancelRawExportOnDisconnect(res);
      if (res.destroyed) return;
    }
    const dataSignal = timeoutMs === undefined ? historyCancellation?.signal :
      AbortSignal.any([historyCancellation!.signal, adminDeadline.signal]);
    if (virtualReader && dataSignal) {
      const sources = await virtualReader.resolve([topic], bearer, dataSignal, () => {
        res.setHeader("x-uns-history-execution", "started");
        if (timeoutMs !== undefined) timer = setTimeout(() => adminDeadline.abort(), timeoutMs);
      });
      if (sources.has(topic)) {
        const {data, stats} = await sources.range(topic, {
          range, limit, aggregate, column: requestedMetricColumn, maxPoints: requestedMaxPoints,
          bucketMs: requestedBucketMs, envelope: toBoolean(query?.["envelope"]),
          incompatible: !!(summaryOnly || transform !== "raw" || timeField === "interval"
            || query?.["tableView"] !== undefined || query?.["table"] || query?.["sessionId"]),
        });
        if (Buffer.byteLength(JSON.stringify({data, stats})) > questdb.maxResponseBytes)
          throw new HttpError(413, "Virtual response exceeds maxResponseBytes.");
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({data, stats});
        return;
      }
    }

    const tableFromQuery = sanitizeTable(String(query?.["table"] ?? ""));
    const tableFromDataSource = resolveTablePrefix(dataSources, topic);
    const { mappings, candidateTables } = await queryDiagnostics.measureHistoryStage("tableMapping", async () => {
      const mappings = await resolveHistoryFromController(topic, { controllerGraphqlUrl, tokenProvider: controllerTokenProvider });
      const candidateTables = tableFromQuery || tableFromDataSource ? [tableFromQuery || tableFromDataSource!] : validateHistoryMappings(mappings);
      return { mappings, candidateTables };
    });
    if (!candidateTables.length) {
      throw new HttpError(
        400,
        "Missing or invalid query param: table (and no matching QuestDB mapping found). Provide ?table= or configure mappings in controller.",
      );
    }
    const parsedPath = { ...parseUnsPath(topic), captureSessionId: parseCaptureSessionId(query?.["sessionId"]) };
    await readAvailableHistory({
      tables: candidateTables, mappings,
      allowMissingRetained: !tableFromQuery && !tableFromDataSource && !exportRange && transform !== "delta",
      signal: historyCancellation?.signal,
    }, async (tables, missingTables) => {
      const { source, schema: tableSchema } = combineHistorySchemas(tables, await mapHistoryRequests(tables, 1, name => readHistory([name], "schema", () => getTableSchema(questdb, name, historyCancellation?.signal)), historyCancellation?.signal), mappings);
      assertHistoryTransform(source, transform);
      if (query["tableView"] !== undefined) {
        const json = await readTableView({
          query, source, schema: tableSchema, parsed: parsedPath, range: exportRange, limit,
          maxScanRows: questdb.maxScanRows, maxResponseBytes: questdb.maxResponseBytes,
          history: historySourceMetadata(tables, mappings, missingTables),
          read: sql => readHistory(tables, "query", () => dataQuery(sql, dataSignal)),
        });
        res.setHeader("Cache-Control", "no-store");
        if (query["tableView"] === "lines") {
          res.vary("Accept-Encoding");
          const encoding = req.acceptsEncodings("br", "gzip", "identity");
          if (!encoding) {
            res.status(406).end();
            return;
          }
          const encoded = await encodeTableLines(json, encoding);
          if (encoded.encoding) res.setHeader("Content-Encoding", encoded.encoding);
          res.status(200).type("application/json").send(encoded.body);
        } else {
          res.status(200).type("application/json").send(json);
        }
        return;
      }
      const tableColumns = tableSchema.columns;
      const temporal = resolveTemporalStrategy(tableColumns, exportRange ? "timestamp" : timeField);
      const dedupeApplied = canApplyDedupe(dedupeRequested, tableColumns);
      let sampling: HistorySamplingInfo;
      let compactCounter = false;
      let sql: string;
      let plans: FiveMinutePlan[] = [];
      if (summaryOnly) {
        sampling = { mode: "summary" };
        sql = buildSummarySql(source, parsedPath, range, temporal, tableColumns);
      } else if (sampledRequested) {
        const metricColumn = resolveMetricColumn(tableSchema, parsedPath, requestedMetricColumn);
        const unitColumn = resolveUnitColumn(tableSchema, metricColumn);
        const bucketMs = requestedBucketMs ?? deriveBucketMs(range, requestedMaxPoints!);
        const bucketAggregate: AggregateMode = transform === "delta" ? "sum" : aggregate;
        sampling = {
          mode: "bucketed",
          requestedMaxPoints,
          bucketMs,
          aggregate: bucketAggregate,
          transform,
          ...(transform === "delta" ? limits.has(topic) ? { counterLimits: limits.get(topic) } : { counterResetPolicy } : {}),
          metricColumn,
          unitColumn,
          ...(transform === "delta" ? { boundaryMode: "interpolated" as const } : {}),
        };
        if (transform === "delta") {
          const rawSql = buildSourceSql(
            source,
            parsedPath,
            counterBoundarySourceRange(range, bucketMs),
            dedupeRequested,
            tableColumns,
            temporal,
            [metricColumn, ...(unitColumn ? [unitColumn] : [])],
          );
          sql = compactCounterSql(rawSql, temporal, metricColumn, unitColumn, bucketMs, limits.get(topic), tableSchema);
          compactCounter = sql !== rawSql;
        } else {
          const sourceSql = buildSourceSql(
            source,
            parsedPath,
            range,
            dedupeRequested,
            tableColumns,
            temporal,
            [metricColumn, ...(unitColumn ? [unitColumn] : [])],
          );
          const envelope = toBoolean(query?.["envelope"]);
          sql = buildBucketSql(sourceSql, temporal, metricColumn, unitColumn, aggregate, bucketMs, requestedMetricColumn, envelope);
          if (!dedupeApplied && !parsedPath.captureSessionId &&
              metricColumn === "numberValue" && temporal.fromColumn === temporal.toColumn &&
              (aggregate === "min" || aggregate === "max" || aggregate === "last" || aggregate === "avg")) {
            const candidates = tables.map(table => fiveMinutePlan({ table, columns: tableColumns, clock: temporal.fromColumn, unit: unitColumn,
              ...range, bucketMs, aggregate, pathPredicates: buildPathPredicates(parsedPath, tableColumns),
              envelope, outputColumn: requestedMetricColumn }));
            if (candidates.every((p): p is FiveMinutePlan => p !== null)) plans = candidates;
          }
        }
      } else {
        if (transform === "delta") {
          const metricColumn = resolveMetricColumn(tableSchema, parsedPath, requestedMetricColumn);
          const unitColumn = resolveUnitColumn(tableSchema, metricColumn);
          const sourceSql = buildSourceSql(
            source,
            parsedPath,
            range,
            dedupeRequested,
            tableColumns,
            temporal,
            [metricColumn, ...(unitColumn ? [unitColumn] : [])],
          );
          const deltaSourceSql = buildCounterDeltaSourceSql(
            sourceSql,
            temporal,
            metricColumn,
            unitColumn,
            counterResetPolicy,
            requestedMetricColumn,
          );
          sampling = { mode: "raw", transform, counterResetPolicy, metricColumn, unitColumn };
          sql = buildCounterDeltaRawSql(deltaSourceSql, limit);
        } else {
          sampling = { mode: "raw", transform };
          sql = buildDataSql(source, parsedPath, range, exportRange ? limit + 1 : limit, dedupeRequested, tableColumns, temporal);
        }
      }

      let rolledResult: Awaited<ReturnType<typeof queryQuestDb>> | undefined;
      let boundedBaseResult: Awaited<ReturnType<typeof readBoundedBase>>;
      let boundedBaseAttempted = false;
      const readyViews = new Set<string>();
      let viewStates = new Map<string, FiveMinuteViewState>();
      if (plans.length) {
        if (!historianBudget) {
          historyCancellation ??= cancelRawExportOnDisconnect(res);
          const remaining = HISTORIAN_RESPONSE_BUDGET_MS - Math.ceil(performance.now() - historyStartedAt);
          const deadline = remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort();
          historianBudget = AbortSignal.any([dataSignal ?? historyCancellation.signal, deadline]);
        }
        const budget = historianBudget;
        const monthly = range.from && range.to && Date.parse(range.to) - Date.parse(range.from) >= 28 * 86_400_000 - 1;
        viewStates = await checkFiveMinuteViews(plans, (catalog, signal) => queryQuestDb(questdb, catalog, signal), budget, !!monthly,
          readiness => logger.info({ component: "questdb-query-diagnostics", event: "history.view-readiness", requestId, ...readiness }),
          async (plan, signal, parallel) => {
            boundedBaseAttempted = true;
            const rowLimit = Math.min(600_000, questdb.maxScanRows);
            const started = performance.now();
            let outcome = "failed";
            try {
              const result = await readHistory([plan.table], "query", () => readWithinHistorianBudget(signal,
                () => readBoundedBase(plan, rowLimit, statement => dataQuery(statement, signal))));
              signal.throwIfAborted();
              boundedBaseResult = result;
              outcome = result ? "complete" : "wait-for-view";
              return !!result;
            } finally {
              logger.info({ component: "questdb-query-diagnostics", event: "history.bounded-base", requestId,
                table: plan.table, rowLimit, mode: parallel ? "parallel" : "sequential",
                outcome: signal.aborted ? "cancelled" : outcome, elapsedMs: Math.round(performance.now() - started) });
            }
          }, () => queryDiagnostics.availableSlots);
        for (const [table, state] of viewStates) if (state === "ready") readyViews.add(table);
        if (!boundedBaseResult && readyViews.size && !budget.aborted) {
          try {
            rolledResult = await readHistory(tables, "query", () => dataQuery(combinedFiveMinuteSql(plans, readyViews), budget));
          } catch (error) {
            if (budget.aborted || boundedBaseAttempted || error instanceof QueryWorkloadError) throw error;
            for (const table of readyViews) viewStates.set(table, "view-read-failed");
          }
        }
        if (!rolledResult) readyViews.clear();
        const unselected = [...viewStates].filter(([table]) => !readyViews.has(table));
        if (unselected.length) logger.info({ component: "questdb-query-diagnostics", event: "history.view-unavailable", requestId,
          views: unselected.map(([table, state]) => ({ table, state })) });
      }
      const rawResult = boundedBaseResult ?? rolledResult ?? await readHistory(tables, "query", () => {
        const budget = historianBudget;
        return budget
          ? readWithinHistorianBudget(budget, () => dataQuery(sql, budget))
          : dataQuery(sql, dataSignal);
      });
      await queryDiagnostics.measureHistoryStage("responsePreparation", () => {
        const result = sampling.mode === "bucketed" && sampling.transform === "delta"
          ? buildBoundaryCounterDeltaResponse(
              rawResult,
              sql,
              range,
              temporal,
              sampling.metricColumn,
              sampling.unitColumn,
              sampling.bucketMs,
              sampling.counterResetPolicy ?? DEFAULT_COUNTER_RESET_POLICY,
              requestedMetricColumn,
              limits.get(topic),
              compactCounter,
            )
          : rawResult;
        const scanRowCount = extractScanRowCount(result.raw);
        if (scanRowCount !== null && scanRowCount > questdb.maxScanRows) {
          throw new HttpError(
            413,
            `Query scan cost exceeded maxScanRows (${questdb.maxScanRows}). Narrow path/time-range or reduce requested scope.`,
          );
        }

        const exportPage = exportRange ? completeRawExportPage(result, limit) : null;
        const stats = {
          ...(sampling.mode === "bucketed" && transform === "raw" && toBoolean(query?.["envelope"]) ? { envelope: true } : {}),
          ...(rolledResult && plans.length === 1 ? { materializedView: plans[0]!.name } : {}),
          historyReads: tables.map(table => readyViews.has(table)
            ? { table, view: table + "_5m" }
            : { table, view: null, reason: boundedBaseResult ? "bounded-base-read" : plans.length ? "no-usable-view" : "query-requires-base",
                ...(viewStates.has(table) ? { viewState: viewStates.get(table) } : {}) }),
          ...(exportRange ? { exportWindow: "half-open" } : {}),
          table: tables.length === 1 ? tables[0] : null,
          history: historySourceMetadata(tables, mappings, missingTables),
          limit,
          from: range.from,
          to: range.to,
          summaryOnly,
          transform,
          counterResetPolicy: transform === "delta" && !limits.size ? counterResetPolicy : undefined,
          timeFieldRequested: timeField,
          timeFieldResolved: temporal.mode,
          timeFromColumn: temporal.fromColumn,
          timeToColumn: temporal.toColumn,
          dedupeRequested,
          dedupeApplied,
          note: range.note,
          rowCount: exportPage ? exportPage.data.length : result.data?.length ?? 0,
          scanRowCount,
          sampling: sampling.mode === "bucketed"
            ? { ...sampling, returnedPoints: result.data?.length ?? 0 }
            : sampling,
        };

        const payload = summaryOnly
          ? {
              data: result.data,
              stats: { ...stats, raw: result.raw },
            }
          : {
              data: exportPage ? exportPage.data : result.data,
              stats: { ...stats, raw: result.raw, truncated: exportPage ? exportPage.truncated : sampling.mode === "raw" && (result.data?.length ?? 0) >= limit },
            };
        const payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
        if (payloadBytes > questdb.maxResponseBytes) {
          throw new HttpError(
            413,
            `Response exceeds maxResponseBytes (${questdb.maxResponseBytes}). Reduce limit or narrow the time-range.`,
          );
        }

        res.status(200).json(payload);
      });
    });
  } catch (error) {
    if (historyCancellation?.signal.aborted || res.destroyed) return;
    if (queryDiagnostics.requestHasSqlWork) res.setHeader("x-uns-history-execution", "started");
    if (adminDeadline.signal.aborted) {
      res.status(503).json({ error: "History request deadline exceeded", requestId });
      return;
    }
    if (error instanceof AuthorizationStatusError || error instanceof HttpError || error instanceof CatchallParameterError || error instanceof HistorySourceError || error instanceof HistoryReadError || error instanceof QueryWorkloadError || error instanceof QuestDbQueryError) {
      res.status(error.status).json({ error: error.message, requestId, ...((error instanceof HistoryReadError || error instanceof HistorySourceError) && error.diagnostic ? { diagnostic: error.diagnostic } : {}) });
      return;
    }

    logger.error({ component: "questdb-query-diagnostics", event: "http.failed", requestId, message: "Catch-all request failed; inspect correlated query diagnostics." });
    res.status(500).json({ error: "Internal server error", requestId });
  } finally {
    clearTimeout(timer);
    historyCancellation?.dispose();
    queryDiagnostics.finishRequest(res.statusCode);
  }
}

// ─── Last-Value Cache (MQTT subscription + in-memory map) ───────────────────

type LastValueEntry = {
  values: Record<string, unknown>; // unified: data → { value: X }, table → { col1: X, col2: Y, ... }
  uom: string | null;
  timestamp: string;
  receivedAt: number;
  dataGroup: string | null;
  packetShape?: "data" | "table";
  history?: ReturnType<typeof historySourceMetadata> & { selectedTables: string[]; latestTiePolicy: string };
  counter?: {
    absoluteValue: number;
    previousValue: number | null;
    previousTimestamp: string | null;
    firstLiveSample?: boolean;
  } | undefined;
};

const lastValueMap = new Map<string, LastValueEntry>();
const entityLastValueMap = new EntityLastValueCache<LastValueEntry>();
const latestLookupCoordinator = new LatestLookupCoordinator<{ entry: LastValueEntry; sql: string }>({
  canLoad: topic => isHistoryAllowed(dataSources, topic),
  timeoutMs: Math.min(questdb.statementTimeoutMs, 5_000),
  runLookup: (lookupId, load) => queryDiagnostics.runRecovery(lookupId, load),
  onJoin: lookupId => queryDiagnostics.joinRecovery(lookupId),
  onThrottle: () => queryDiagnostics.cache("throttled"),
});
let lvMqttInput: UnsMqttProxy | undefined;
let lvActiveTopics: string[] = [];

function sanitizeTopic(topic: string): string {
  return typeof topic === "string" && topic.endsWith("/") ? topic.slice(0, -1) : topic;
}

function timestampMs(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const parsed = new Date(String(value)).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function buildCounterCacheState(
  topic: string,
  currentValue: unknown,
  timestamp: string | undefined,
): LastValueEntry["counter"] | undefined {
  const absoluteValue = toNumber(currentValue);
  if (absoluteValue === null) return undefined;

  const previousEntry = lastValueMap.get(topic);
  // Only a cold first sample can lack an operand because of restart. Never
  // bridge a known discontinuity, duplicate, or out-of-order live packet.
  if (!previousEntry && timestamp) {
    return { absoluteValue, previousValue: null, previousTimestamp: null, firstLiveSample: true };
  }
  const previousEntryValue = previousEntry && (previousEntry.history?.tables.length ?? 0) <= 1 && !previousEntry.history?.missingTables?.length ? toNumber(previousEntry.values["value"]) : null;
  const currentMs = timestampMs(timestamp);
  const previousMs = timestampMs(previousEntry?.timestamp);
  const hasLaterTimestamp = currentMs === null || previousMs === null || currentMs > previousMs;
  const previousValue = hasLaterTimestamp ? previousEntryValue : null;

  return {
    absoluteValue,
    previousValue,
    previousTimestamp: previousValue === null ? null : previousEntry?.timestamp ?? null,
  };
}

function buildSeedCounterState(value: unknown): LastValueEntry["counter"] | undefined {
  const absoluteValue = toNumber(value);
  if (absoluteValue === null) return undefined;
  return {
    absoluteValue,
    previousValue: null,
    previousTimestamp: null,
  };
}

const activeTopicDiscovery = new BoundedTopicRefresh(async signal => {
  if (!controllerGraphqlUrl) return [];
  const token = await controllerTokenProvider.getAccessToken();
  signal.throwIfAborted();
  const document = gql`query GetUnsNodes { GetUnsNodes { id type fullTopic } }`;
  const result: any = await request({
    url: controllerGraphqlUrl, document, signal,
    ...(token ? { requestHeaders: { Authorization: `Bearer ${token}` } } : {}),
  });
  const nodes: any[] = result?.GetUnsNodes ?? [];
  return nodes.filter((n: any) => n.type === "Attribute" && typeof n.fullTopic === "string")
    .map((n: any) => sanitizeTopic(n.fullTopic))
    .filter((topic: string) => isCacheAllowed(dataSources, topic));
}, 5000, ready => {
  if (!ready) logger.warn("[last-value-cache] Controller topic discovery unavailable; keeping current subscriptions and retrying after the active request ends.");
});

async function fetchActiveTopicsFromController(): Promise<string[]> {
  return await activeTopicDiscovery.refresh() ?? lvActiveTopics;
}

function updateLastValue(topic: string, mqttMessage: string): void {
  try {
    if (!isCacheAllowed(dataSources, topic)) return;

    const unsPacket = UnsPacket.parseMqttPacket(mqttMessage);
    if (!unsPacket) return;

    const msg = unsPacket.message;
    const data = msg?.data;
    const table = (msg as any)?.table;

    if (data) {
      // Data attribute → single value stored as { value: X }
      const timestamp = data.time ?? new Date().toISOString();
      const entry: LastValueEntry = {
        packetShape: "data",
        values: { value: data.value ?? null },
        uom: data.uom ?? null,
        timestamp,
        receivedAt: Date.now(),
        dataGroup: data.dataGroup ?? null,
        counter: buildCounterCacheState(topic, data.value ?? null, data.time ?? undefined),
      };
      lastValueMap.set(topic, entry);
      entityLastValueMap.updateTopic(topic, entry);
    } else if (table) {
      // Table attribute → multi-column values stored as { col1: X, col2: Y, ... }.
      // UnsPacket normalizes legacy arrays to the canonical named object first.
      const columns = tableColumnsToLastValues(table.columns);
      if (Object.keys(columns).length > 0) {
        const entry: LastValueEntry = {
          packetShape: "table",
          values: columns,
          uom: null,
          timestamp: table.time ?? new Date().toISOString(),
          receivedAt: Date.now(),
          dataGroup: table.dataGroup ?? null,
        };
        lastValueMap.set(topic, entry);
        entityLastValueMap.updateTopic(topic, entry);
      }
    }
  } catch {
    // best effort — drop malformed packets silently
  }
}

async function initLastValueCache(): Promise<void> {
  if (!lastValueCacheConfig.enabled) {
    logger.info("[last-value-cache] Disabled by config.");
    return;
  }

  // Initial topic fetch
  lvActiveTopics = await fetchActiveTopicsFromController();
  if (lvActiveTopics.length === 0) {
    logger.warn("[last-value-cache] No active topics found — will retry on next refresh.");
  } else {
    logger.info(`[last-value-cache] Subscribing to ${lvActiveTopics.length} data topics.`);
  }

  // Create MQTT input proxy
  const lvProcess = unsProxyProcess;
  lvMqttInput = await lvProcess.createUnsMqttProxy(
    inputChannel.host,
    "lastValueCacheInput",
    config.uns.instanceMode ?? "wait",
    config.uns.handover ?? true,
    {
      handoverStateContract: "api-cache-input-v1",
      ...mqttChannelParameters(inputChannel),
      mqttSubToTopics: lvActiveTopics.length > 0 ? lvActiveTopics : ["$none"],
      subscribeThrottlingDelay: 0,
    },
  );

  lvMqttInput.event.on("input", async (mqttEvent: any) => {
    const topic = sanitizeTopic(mqttEvent.topic ?? "");
    if (!topic) return;
    updateLastValue(topic, mqttEvent.message);
  });

  // Periodic topic refresh
  backgroundTimers.push(setInterval(() => {
    if (!unsProxyProcess.isActive()) return;
    void acceptedWork.track((async () => {
    const newTopics = await fetchActiveTopicsFromController();
    const change = topicSubscriptionDelta(lvActiveTopics, newTopics);
    if (!change.added.length && !change.removed.length) return;

    const oldCount = lvActiveTopics.length;
    lvActiveTopics = change.topics;

    if (lvMqttInput) {
      if (change.removed.length > 0) await lvMqttInput.unsubscribeAsync(change.removed);
      if (change.added.length > 0) await lvMqttInput.subscribeAsync(change.added);
    }

    logger.info(`[last-value-cache] Topic refresh: ${oldCount} → ${lvActiveTopics.length} topics.`);

    })().catch(() => logger.warn("Last-value topic refresh failed.")));
  }, lastValueCacheConfig.topicRefreshIntervalMs));

  // Periodic stale eviction
  const evictionInterval = Math.max(lastValueCacheConfig.staleTtlMs / 4, 60_000);
  backgroundTimers.push(setInterval(() => {
    if (!unsProxyProcess.isActive()) return;
    const cutoff = Date.now() - lastValueCacheConfig.staleTtlMs;
    let evicted = 0;
    for (const [key, entry] of lastValueMap) {
      if (entry.receivedAt < cutoff) {
        lastValueMap.delete(key);
        evicted++;
      }
    }
    if (evicted > 0) {
      logger.info(`[last-value-cache] Evicted ${evicted} stale entries (${lastValueMap.size} remaining).`);
    }
  }, evictionInterval));

  // A stateful successor defers any optional preload until activation.
  // The last-value cache is rebuilt locally after ownership changes.
  if (!statefulMigration) startCacheSeed();

  logger.info("[last-value-cache] Initialized.");
}

const backgroundCacheSeed = new BackgroundCacheSeed<{ entry: LastValueEntry; sql: string }>({
  hasValue: topic => lastValueMap.has(topic),
  load: tryQuestDbLastRowFallback,
  apply: (topic, fallback) => {
    const selected = preserveConcurrentCacheValue(lastValueMap.get(topic), fallback.entry);
    if (!selected.inserted) return false;
    lastValueMap.set(topic, selected.entry);
    entityLastValueMap.updateTopic(topic, selected.entry);
    return true;
  },
  onError: () => logger.debug("[last-value-cache] Seed unavailable; inspect correlated recovery diagnostics."),
});

function startCacheSeed(): void {
  if (historyReader || !lastValueCacheConfig.enabled || lastValueCacheConfig.seedOnStartup !== true) return;
  void acceptedWork.track(queryDiagnostics.runBackground("cache-seed", async () => {
    const result = await backgroundCacheSeed.start(lvActiveTopics);
    logger.info(`[last-value-cache] Seeded ${result.inserted} entries from QuestDB (${lastValueMap.size} total in cache).`);
  }).catch(() => logger.warn("[last-value-cache] QuestDB seed failed; inspect correlated recovery diagnostics.")));
}

// ─── Batch Endpoint (POST /api/catchall/batch) ─────────────────────────────
// The catch-all route middleware emits apiGetEvent for ALL HTTP methods,
// so we intercept POST /api/catchall/batch inside the existing handler.

function batchPath(req: UnsEvents["apiGetEvent"]["req"]): string {
  // Express may already have stripped the base path from req.path.
  const path = String(req.originalUrl ?? req.url ?? "").split("?")[0] ?? "";
  return normalizeRequestPath(path);
}

function isBatchRequest(req: UnsEvents["apiGetEvent"]["req"]): boolean {
  if (req.method !== "POST") return false;
  const normalizedUrl = batchPath(req);
  return (
    normalizedUrl === `${apiBasePath}/batch` ||
    normalizedUrl === `${apiBasePath}/batch/last` ||
    normalizedUrl === `${apiBasePath}/batch/trace` ||
    normalizedUrl === `${apiBasePath}/batch/range`
  );
}

function resolveBatchMode(req: any, body: any): string {
  // URL-based mode takes priority: /batch/last → "last", /batch/range → "range"
  const normalizedUrl = batchPath(req);
  if (normalizedUrl.endsWith("/trace")) return "range";
  if (normalizedUrl.endsWith("/last")) return "last";
  if (normalizedUrl.endsWith("/range")) return "range";
  // Fall back to body mode field
  return String(body?.mode ?? "last").toLowerCase();
}

async function handleBatchRequest(req: any, res: any, requestId: string): Promise<void> {
  // Parse body
  const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  const topics: string[] = Array.isArray(body?.topics) ? body.topics.map((t: unknown) => String(t).trim()).filter(Boolean) : [];
  let entitySelectors: EntityHistorySelector[];
  try {
    entitySelectors = parseEntityHistorySelectors(body?.entitySelectors);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : "Invalid entitySelectors");
  }

  if (topics.length === 0 && entitySelectors.length === 0) {
    throw new HttpError(400, "Request body must contain non-empty 'topics' or 'entitySelectors'.");
  }
  if (topics.length > 500) {
    throw new HttpError(400, "Maximum 500 topics per batch request.");
  }

  const accessRules = await resolveCatchAllAccessRules(req, catchAllAuth);
  for (const topic of topics) validateCatchAllTopicAccess(topic, accessRules);

  const mode = resolveBatchMode(req, body);
  if (mode !== "last" && mode !== "range") {
    throw new HttpError(400, `Unsupported mode: '${mode}'. Supported: 'last', 'range'.`);
  }

  const cancellation = cancelRawExportOnDisconnect(res);
  const bearer = extractBearerToken(req.headers["authorization"]) ?? "";
  try {
    if (mode === "last") {
      if (body?.sessionId !== undefined) throw new HttpError(400, "sessionId requires range history; latest-value cache is not session filtered.");
      const transform = parseHistoryTransformMode(body?.transform);
      const counterResetPolicy = parseCounterResetPolicy(body?.counterResetPolicy ?? body?.resetPolicy);
      const bindingConsistency=parseBindingConsistency(body?.bindingConsistency);
      if(bindingConsistency==='current'&&!entitySelectors.length) throw new HttpError(400,'Current binding consistency requires entitySelectors.');
      await handleBatchLast(topics, entitySelectors, res, { transform, counterResetPolicy, bindingConsistency }, accessRules, cancellation.signal, bearer);
    } else {
      await handleBatchRange(topics, entitySelectors, body, res, accessRules, cancellation.signal, bearer);
    }
  } finally {
    cancellation.dispose();
  }
}

// ── Lazy QuestDB fallback for batch/last ─────────────────────────────────────
//
// When a topic is not in the in-memory MQTT cache (for example because the
// message was published while uns-api-global was down, or the publisher is
// emitting sparse lifecycle events that we missed), fall back to a single
// QuestDB "latest row" lookup. The result is also inserted into lastValueMap
// so subsequent requests hit the fast path.
//
// A short-lived throttle map prevents us from re-querying the same
// permanently-empty topic on every tick.
const BATCH_LAST_FALLBACK_LIMIT = 20;
const batchLastFallbackRotation = new BudgetedFallbackRotation(BATCH_LAST_FALLBACK_LIMIT);

type BatchLastOptions = {
  bindingConsistency?: "cached" | "current";
  transform: HistoryTransformMode;
  counterResetPolicy: CounterResetPolicy;
};

type BatchLastCounterResult = {
  absoluteValue: number;
  previousValue: number | null;
  previousTimestamp: string | null;
  delta: number | null;
  reset: boolean;
  resetPolicy: CounterResetPolicy;
};

type BatchLastResult = {
  topic: string;
  value: unknown;
  values: Record<string, unknown> | null;
  uom: string | null;
  timestamp: string | null;
  dataGroup: string | null;
  ageMs: number | null;
  source: "cache" | "questdb" | "miss" | "virtual";
  sql: string | null;
  counter: BatchLastCounterResult | null;
  history?: LastValueEntry["history"];
  status?: number;
  error?: string;
};

function buildBatchLastCounterResult(
  entry: LastValueEntry,
  resetPolicy: CounterResetPolicy,
): BatchLastCounterResult | null {
  if (entry.packetShape === "table") return null;
  const computed = computeCounterDeltaValue(
    entry.counter?.absoluteValue ?? entry.values["value"],
    entry.counter?.previousValue ?? null,
    resetPolicy,
  );
  if (!computed) return null;
  return {
    absoluteValue: computed.absoluteValue,
    previousValue: computed.previousValue,
    previousTimestamp: computed.previousValue === null ? null : entry.counter?.previousTimestamp ?? null,
    delta: computed.delta,
    reset: computed.reset,
    resetPolicy,
  };
}

function buildBatchLastResult(
  topic: string,
  entry: LastValueEntry,
  source: "cache" | "questdb",
  sql: string | null,
  now: number,
  options: BatchLastOptions,
): BatchLastResult {
  if (options.transform === "delta" && ((entry.history?.tables.length ?? 0) > 1 || entry.history?.missingTables?.length)) {
    throw new HistorySourceError("Counter continuity across publishers is unknown. Use absolute latest values.");
  }
  const counter = buildBatchLastCounterResult(entry, options.counterResetPolicy);
  const deltaValues: Record<string, unknown> | null = counter
    ? {
        value: counter.delta,
        counterValue: counter.absoluteValue,
        previousCounterValue: counter.previousValue,
        counterReset: counter.reset,
      }
    : null;
  return {
    topic,
    value: options.transform === "delta" ? counter?.delta ?? null : entry.packetShape === "table" ? null : entry.values["value"] ?? null,
    values: options.transform === "delta" ? deltaValues : entry.values,
    uom: entry.uom,
    timestamp: entry.timestamp,
    dataGroup: entry.dataGroup,
    ageMs: now - entry.receivedAt,
    source,
    sql,
    counter,
    ...(entry.history ? { history: entry.history } : {}),
  };
}

function failedBatchLastResult(topic: string, error: unknown): BatchLastResult {
  return { topic, value: null, values: null, uom: null, timestamp: null, dataGroup: null, ageMs: null, source: "miss", sql: null, counter: null, status: error instanceof HistorySourceError || error instanceof LatestLookupError || error instanceof HistoryReadError ? error.status : 503, error: error instanceof HistorySourceError || error instanceof LatestLookupError || error instanceof HistoryReadError ? error.message : "Latest-value recovery failed.", ...((error instanceof HistoryReadError || error instanceof HistorySourceError) && error.diagnostic ? { diagnostic: error.diagnostic } : {}) };
}

async function tryQuestDbLastRowFallback(topic: string, before?: string): Promise<{ entry: LastValueEntry; sql: string } | null> {
  return latestLookupCoordinator.run(topic, async signal => {
    const override = resolveTablePrefix(dataSources, topic);
    const mappings = await resolveHistoryFromController(topic, { controllerGraphqlUrl, tokenProvider: controllerTokenProvider });
    const candidateTables = override ? [override] : validateHistoryMappings(mappings);
    if (!candidateTables.length) return null;
    if (before && candidateTables.length !== 1) {
      throw new HistorySourceError("Counter continuity across publishers is unknown. Use absolute latest values.");
    }
    return readAvailableHistory({
      tables: candidateTables, mappings, allowMissingRetained: !override, signal,
    }, async (tables, missingTables) => {
      const { source, schema } = combineHistorySchemas(tables, await mapHistoryRequests(tables, 1, table => readHistory([table], "schema", () => getTableSchema(questdb, table, signal)), signal), mappings);
      const temporal = resolveTemporalStrategy(schema.columns, 'auto');
      const sql = buildLatestHistorySql(source, topic, schema, temporal, before);
      const result = await readHistory(tables, "query", () => queryQuestDb(questdb, sql, signal, "latest-fallback"));
      const scanRows = extractScanRowCount(result.raw);
      if (scanRows !== null && scanRows > questdb.maxScanRows) throw new LatestLookupError("Latest-value recovery exceeds maxScanRows.", 413);
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > questdb.maxResponseBytes) throw new LatestLookupError('Latest-value response exceeds the configured byte limit.', 413);
      const columns = Array.isArray(result.raw['columns']) ? (result.raw['columns'] as Array<{ name: string }>).map(column => column.name) : [];
      const suffix = mappings[0]?.suffix?.replace(/^_+/, "");
      const packetShape = suffix === "data" || suffix === "table" ? suffix : undefined;
      const selected = selectArchivedLatest(columns, result.data as unknown[][], temporal, packetShape);
      if (!selected) return null;
      const selectedTables = selected.selectedTables.length ? selected.selectedTables : tables;
      return {
        entry: {
          packetShape: selected.packetShape,
          values: selected.values, uom: selected.uom, timestamp: selected.timestamp,
          receivedAt: selected.receivedAt, dataGroup: null,
          counter: tables.length === 1 && !missingTables.length && selected.packetShape === 'data' ? buildSeedCounterState(selected.values['value']) : undefined,
          history: { ...historySourceMetadata(tables, mappings, missingTables), selectedTables, latestTiePolicy: 'same-value-or-conflict' },
        }, sql,
      };
    });
  }, before);
}

async function resolveBatchLastResults(topics: string[], options: BatchLastOptions, signal: AbortSignal, sources?: VirtualSources): Promise<BatchLastResult[]> {
  const now = Date.now();

  // First pass: serve everything from the in-memory cache and collect misses.
  // The SQL field describes the current value only. A recovered previous
  // operand never changes the source of a live MQTT value.
  type MissIndex = { topic: string; idx: number; live?: LastValueEntry };
  const results: BatchLastResult[] = new Array(topics.length);
  const misses: MissIndex[] = [];
  const virtual = new Map<string, number[]>();

  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i]!;
    if (sources?.has(topic)) {
      const key = sanitizeTopic(topic);
      virtual.set(key, [...(virtual.get(key) ?? []), i]);
      continue;
    }
    const entry = lastValueMap.get(topic);
    if (entry) {
      queryDiagnostics.cache("cacheHits");
      try {
        results[i] = buildBatchLastResult(topic, entry, "cache", null, now, options);
        if (options.transform === "delta" && entry.counter?.firstLiveSample) {
          misses.push({ topic, idx: i, live: entry });
        }
      } catch (error) { results[i] = failedBatchLastResult(topic, error); }
      continue;
    }
    results[i] = {
      topic,
      value: null,
      values: null,
      uom: null,
      timestamp: null,
      dataGroup: null,
      ageMs: null,
      source: "miss",
      sql: null,
      counter: null,
    };
    queryDiagnostics.cache("cacheMisses");
    misses.push({ topic, idx: i });
  }

  // Second pass: try QuestDB fallback for misses, with throttling + caps so
  // we don't hammer the database on repeat requests for permanently-empty
  // topics. Successful lookups are inserted into lastValueMap so the next
  // batch call hits the fast path.
  if (sources && virtual.size) {
    await mapHistoryRequests([...virtual], historyRequestConcurrency, async ([key, indices]) => {
      let result: BatchLastResult;
      try {
        if (options.transform !== "raw") throw new CatchallParameterError(400, "Virtual counters do not support delta.");
        result = await sources.latest(key, now);
      } catch (error) {
        result = failedBatchLastResult(key, error);
        if (error instanceof CatchallParameterError) Object.assign(result, {status: error.status, error: error.message});
      }
      for (const index of indices) results[index] = {...result, topic: topics[index]!};
    }, signal);
  }
  // MQTT-only misses must not consume the limited recovery budget.
  const eligible = batchLastFallbackRotation.select(
    misses.filter(({ topic }) => isHistoryAllowed(dataSources, topic)),
    topics,
  );

  if (eligible.length > 0) {
    await mapHistoryRequests(eligible, historyRequestConcurrency, async ({ topic, idx, live }) => {
      try {
        if (live) {
          const before = live.counter?.firstLiveSample && counterCutoff(live.timestamp);
          const prior = before && lastValueMap.get(topic) === live
            ? await tryQuestDbLastRowFallback(topic, before) : null;
          const current = lastValueMap.get(topic);
          if (!current) return;
          // The previous packet belongs only to the exact live sample that
          // triggered this read. A newer MQTT packet already has its own pair.
          if (current === live && before && prior && live.counter?.firstLiveSample) {
            const previous = previousCounterReading(before, live.uom, prior.entry);
            if (previous) live.counter = { absoluteValue: live.counter.absoluteValue, ...previous };
          }
          results[idx] = buildBatchLastResult(topic, current, "cache", null, Date.now(), options);
          return;
        }
        // A live packet or another request may have filled a miss while this
        // bounded batch waited. Avoid unnecessary recovery SQL in that case.
        const fallback = lastValueMap.has(topic) ? null : await tryQuestDbLastRowFallback(topic);
        const concurrent = lastValueMap.get(topic);
        if (!fallback && !concurrent) return;
        const selected = fallback ? preserveConcurrentCacheValue(concurrent, fallback.entry) : { entry: concurrent!, inserted: false };
        if (selected.inserted) {
          lastValueMap.set(topic, selected.entry);
          entityLastValueMap.updateTopic(topic, selected.entry);
        }
        results[idx] = buildBatchLastResult(topic, selected.entry, selected.inserted ? "questdb" : "cache", selected.inserted ? fallback!.sql : null, Date.now(), options);
      } catch (error) {
        const concurrent = lastValueMap.get(topic);
        try { results[idx] = concurrent && concurrent !== live ? buildBatchLastResult(topic, concurrent, "cache", null, Date.now(), options) : failedBatchLastResult(topic, error); }
        catch (conflict) { results[idx] = failedBatchLastResult(topic, conflict); }
      }
    }, signal);
  }

  return results;
}

async function handleBatchLast(
  topics: string[],
  entitySelectors: EntityHistorySelector[],
  res: any,
  options: BatchLastOptions,
  accessRules: string[],
  signal: AbortSignal,
  bearer: string,
): Promise<void> {
  if (entitySelectors.length && options.transform === "delta") {
    throw new HttpError(400, "entitySelectors do not support transform=delta until cross-binding boundary calculation is enabled.");
  }
  if (entitySelectors.length && !entityBindingClient) {
    throw new HttpError(503, "Entity last values require a configured controller GraphQL endpoint.");
  }

  let entityPlan: Awaited<ReturnType<typeof planEntityCurrentBindings>> | null = null;
  if (entitySelectors.length) {
    try {
      entityPlan = await planEntityCurrentBindings(entityBindingClient!, entitySelectors, new Date(), {requireCurrent:options.bindingConsistency==="current"});
    } catch (error) {
      throw new HttpError(503, `Entity binding resolution failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const accessFailure = assessEntityPlanAccess(
      entityPlan,
      (topic) => isTopicAllowedByAccessRules(topic, accessRules),
      (topic) => isHistoryAllowed(dataSources, topic),
    );
    if (accessFailure === "path-access-denied") {
      throw new HttpError(403, "An entity binding is outside the caller's topic access rules.");
    }
    if (accessFailure === "data-source-disabled") {
      throw new HttpError(403, "An entity binding is not configured for data queries in dataSources.");
    }
    for (const selector of entityPlan.selectors) {
      entityLastValueMap.replaceBindings(selector, selector.intervals.map((interval) => ({
        ...(interval.bindingValidFrom ? {validFrom:interval.bindingValidFrom} : {}),
        ...(interval.bindingValidTo!==undefined ? {validTo:interval.bindingValidTo} : {}),
        topic: interval.topic,
        bindingRevision: interval.bindingRevision,
        bindingDigest: interval.bindingDigest,
      })));
    }
  }

  const entityTopics = Array.from(new Set(
    entityPlan?.selectors.flatMap((selector) => selector.intervals.map((interval) => interval.topic)) ?? [],
  ));
  const paths = [...topics, ...entityTopics];
  const sources = await virtualReader?.resolve(paths, bearer, signal);
  if (sources && entityTopics.some(t => sources.has(t)))
    throw new HttpError(400, "Virtual attributes require explicit topic selection.");
  const allResults = await resolveBatchLastResults(paths, options, signal, sources);
  const topicResults = allResults.slice(0, topics.length);
  const entityTopicResults = new Map(
    allResults.slice(topics.length).map((result) => [result.topic, result]),
  );
  for (const topic of entityTopics) {
    const entry = lastValueMap.get(topic);
    if (entry) entityLastValueMap.updateTopic(topic, entry);
  }
  const entityResults = (entityPlan?.selectors ?? []).map((selector) => {
    const candidates = selector.intervals.map((interval) => ({
      interval,
      result: entityTopicResults.get(interval.topic),
    }));
    const cached = entityLastValueMap.get(selector);
    const selected = cached
      ? candidates.find((candidate) =>
          candidate.interval.topic === cached.topic
          && candidate.interval.bindingRevision === cached.bindingRevision
          && candidate.interval.bindingDigest === cached.bindingDigest)
      : undefined;
    const selectedResult = selected?.result?.timestamp
      ? selected.result
      : cached
        ? buildBatchLastResult(cached.topic, cached.value, "cache", null, Date.now(), options)
        : undefined;
    return {
      stableEntityId: selector.stableEntityId,
      attributePath: selector.attributePath,
      status: selector.status,
      error: selectedResult ? null : candidates.find(candidate => candidate.result?.error)?.result?.error ?? null,
      topic: selected?.interval.topic ?? null,
      bindingRevision: selected?.interval.bindingRevision ?? null,
      bindingDigest: selected?.interval.bindingDigest ?? null,
      value: selectedResult?.value ?? null,
      values: selectedResult?.values ?? null,
      uom: selectedResult?.uom ?? null,
      timestamp: selectedResult?.timestamp ?? null,
      dataGroup: selectedResult?.dataGroup ?? null,
      ageMs: selectedResult?.ageMs ?? null,
      source: selectedResult?.source ?? "miss",
      sql: selectedResult?.sql ?? null,
      history: selectedResult?.history ?? null,
      candidateTopics: candidates.map((candidate) => ({
        topic: candidate.interval.topic,
        bindingRevision: candidate.interval.bindingRevision,
        bindingDigest: candidate.interval.bindingDigest,
        source: candidate.result?.source ?? "miss",
        timestamp: candidate.result?.timestamp ?? null,
      })),
    };
  });

  const payload = {
    results: topicResults,
    entityResults,
    stats: {
      requested: topics.length,
      requestedEntities: entitySelectors.length,
      hits: topicResults.filter(r => r.source === "cache").length,
      virtualHits: topicResults.filter(r => r.source === "virtual" && r.timestamp !== null).length,
      questdbHits: topicResults.filter(r => r.source === "questdb").length,
      misses: topicResults.filter(r => r.source === "miss" && !r.error).length,
      failed: topicResults.filter(r => r.error).length,
      entityHits: entityResults.filter(r => r.source !== "miss").length,
      entityMisses: entityResults.filter(r => r.source === "miss").length,
      bindingSource: entityPlan?.bindingSource ?? null,
      bindingConsistency:options.bindingConsistency ?? "cached",
      cacheSize: lastValueMap.size,
      entityCacheSize: entityLastValueMap.size,
      transform: options.transform,
    },
  };
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > questdb.maxResponseBytes) throw new HttpError(413, "Latest-value response exceeds maxResponseBytes.");
  res.status(200).json(payload);
}

async function handleBatchRange(
  topics: string[],
  entitySelectors: EntityHistorySelector[],
  body: any,
  res: any,
  accessRules: string[],
  signal: AbortSignal,
  bearer: string,
): Promise<void> {
  const captureSessionId = parseCaptureSessionId(body?.sessionId);
  if (captureSessionId && entitySelectors.length) throw new HttpError(400, "sessionId requires explicit topic history, not entity selectors.");
  const limit = clampLimit(body?.limit, questdb.defaultLimit, questdb.maxLimit);
  const summaryOnly = toBoolean(body?.summaryOnly ?? false);
  const transform = parseHistoryTransformMode(body?.transform);
  const counterResetPolicy = parseCounterResetPolicy(body?.counterResetPolicy ?? body?.resetPolicy);
  if (summaryOnly && transform !== "raw") {
    throw new HttpError(400, "summaryOnly cannot be combined with transform=delta.");
  }
  const dedupeRequested = body?.dedupe === undefined ? transform !== "delta" : toBoolean(body.dedupe);
  const timeField = parseTimeFieldPreference(body?.timeField);
  const requestedMaxPoints = parsePositiveIntegerParam(body?.maxPoints, "maxPoints");
  const requestedBucketMs = parsePositiveIntegerParam(body?.bucketMs, "bucketMs");
  const aggregate = parseAggregateMode(body?.aggregate) ?? DEFAULT_BUCKET_AGGREGATE;
  const requestedMetricColumn = parseOptionalColumnParam(body?.column ?? body?.metricColumn, "column");
  const sampledRequested = !summaryOnly && (requestedMaxPoints !== null || requestedBucketMs !== null);
  const limits = parseCounterLimits(body, topics, sampledRequested && transform === "delta");
  if (entitySelectors.length && summaryOnly) {
    throw new HttpError(400, "entitySelectors do not support summaryOnly until cross-binding aggregation is enabled.");
  }
  if (entitySelectors.length && transform === "delta") {
    throw new HttpError(400, "entitySelectors do not support transform=delta until cross-binding boundary calculation is enabled.");
  }
  if (
    sampledRequested &&
    requestedMaxPoints !== null &&
    requestedBucketMs === null &&
    (!hasQueryValue(body?.from) || !hasQueryValue(body?.to))
  ) {
    throw new HttpError(400, "Body field maxPoints requires explicit from and to timestamps.");
  }
  const requestedRange = normalizeRange(
    body?.from,
    body?.to,
    questdb,
    sampledRequested ? questdb.maxSampleLookbackHours : undefined,
  );

  const bindingConsistency = parseBindingConsistency(body?.bindingConsistency);
  if (bindingConsistency === 'current' && !entitySelectors.length) throw new HttpError(400, 'Current binding consistency requires entitySelectors.');

  // Check topic filtering
  for (const topic of topics) {
    if (!isHistoryAllowed(dataSources, topic)) {
      throw new HttpError(403, `Topic '${topic}' is not configured for history queries in dataSources.`);
    }
  }

  if (entitySelectors.length && !entityBindingClient) {
    throw new HttpError(503, "Entity history requires a configured controller GraphQL endpoint.");
  }
  let entityPlan: Awaited<ReturnType<typeof planEntityHistoryBindings>> | null = null;
  if (entitySelectors.length) {
    try {
      entityPlan = await planEntityHistoryBindings(entityBindingClient!, entitySelectors, {
        from: requestedRange.from!,
        to: requestedRange.to!,
      }, {requireCurrent: bindingConsistency === "current"});
    } catch (error) {
      throw new HttpError(503, `Entity binding resolution failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const accessFailure = assessEntityPlanAccess(
      entityPlan,
      (topic) => isTopicAllowedByAccessRules(topic, accessRules),
      (topic) => isHistoryAllowed(dataSources, topic),
    );
    if (accessFailure === "path-access-denied") {
      throw new HttpError(403, "An entity binding is outside the caller's topic access rules.");
    }
    if (accessFailure === "data-source-disabled") {
      throw new HttpError(403, "An entity binding is not configured for history queries in dataSources.");
    }
  }

  const queryRequests = [
    ...topics.map((topic) => ({
      topic,
      range: requestedRange,
      entitySelectorIndex: null as number | null,
      bindingRevision: null as string | null,
      bindingDigest: null as string | null,
      crossBindingSample: false,
    })),
    ...(entityPlan?.selectors.flatMap((selector, entitySelectorIndex) =>
      selector.intervals.map((interval) => ({
        topic: interval.topic,
        range: { from: interval.from, to: interval.to, toExclusive: interval.toExclusive },
        entitySelectorIndex,
        bindingRevision: interval.bindingRevision,
        bindingDigest: interval.bindingDigest,
        crossBindingSample: sampledRequested && selector.intervals.length > 1,
      }))) ?? []),
  ];

  const sources = await virtualReader?.resolve(queryRequests.map(r => r.topic), bearer, signal);
  async function selectHistory(topic: string) {
    const tableFromDataSource = resolveTablePrefix(dataSources, topic);
    const mappings = await resolveHistoryFromController(topic, { controllerGraphqlUrl, tokenProvider: controllerTokenProvider });
    const candidateTables = tableFromDataSource ? [tableFromDataSource] : validateHistoryMappings(mappings);
    return { tableFromDataSource, mappings, candidateTables };
  }

  // Plan only strict counter batches. Resolve every path independently before
  // grouping, and keep the query promise local to this authorized request.
  const selections = new Map<string, Awaited<ReturnType<typeof selectHistory>>>();
  const planningErrors = new Map<string, unknown>();
  const groups = new Map<string, CounterRead>();
  if (limits.size > 1 && !dedupeRequested && !captureSessionId) {
    const stored = topics.filter(topic => !sources?.has(topic));
    const bucketMs = requestedBucketMs ?? deriveBucketMs(requestedRange, requestedMaxPoints!);
    await mapHistoryRequests(stored, historyRequestConcurrency, async topic => {
      try {
        selections.set(topic, await selectHistory(topic));
      } catch (error) {
        planningErrors.set(topic, error);
      }
    }, signal);
    const byTable = new Map<string, string[]>();
    for (const topic of stored) {
      const tables = selections.get(topic)?.candidateTables;
      if (tables?.length !== 1) continue;
      const table = tables[0]!;
      if (!byTable.has(table)) byTable.set(table, []);
      byTable.get(table)!.push(topic);
    }
    await mapHistoryRequests([...byTable], historyRequestConcurrency, async ([table, members]) => {
      if (members.length < 2) return;
      try {
        const schema = await readHistory([table], "schema", () => getTableSchema(questdb, table, signal));
        const temporal = resolveTemporalStrategy(schema.columns, timeField);
        const counters = members.flatMap(topic => {
          try {
            const path = parseUnsPath(topic);
            const metric = resolveMetricColumn(schema, path, requestedMetricColumn);
            return [{ topic, path, metric, unit: resolveUnitColumn(schema, metric) }];
          } catch (error) {
            planningErrors.set(topic, error);
            return [];
          }
        });
        const reads = planCounterReads(table, counters, requestedRange, temporal, bucketMs, schema,
          sql => readHistory([table], "query", () => queryQuestDb(questdb, sql, signal)));
        for (const [topic, read] of reads) groups.set(topic, read);
      } catch (error) {
        for (const topic of members) planningErrors.set(topic, error);
      }
    }, signal);
  }
  // Resolve paths in bounded parallel work using the effective deployment
  // allocation. Each path reads schemas serially to avoid nested fan-out.
  // A batch must not exhaust its own shared query waiting budget.
  // Each result carries the
  // full multi-line QuestDB SQL that was executed (`sql` field) so the
  // controller can surface it in the Explore dialog's "Show SQL" flow.
  // Pretty-printed form (what `buildDataSql` / `buildSummarySql` emit)
  // rather than the compacted one-liner `queryQuestDb` passes on the
  // wire — pasting into the QuestDB Web Console is the target use case,
  // and the multi-line form is drastically easier to read.
  const results = await mapHistoryRequests(
    queryRequests, historyRequestConcurrency, async (queryRequest) => {
      const { topic, range } = queryRequest;
      try {
        if (sources?.has(topic)) {
          const result = await sources.range(topic, {
            range, limit, aggregate, column: requestedMetricColumn, maxPoints: requestedMaxPoints,
            bucketMs: requestedBucketMs, envelope: toBoolean(body?.envelope),
            incompatible: !!(summaryOnly || transform !== "raw" || timeField === "interval" ||
              body?.table || captureSessionId || queryRequest.entitySelectorIndex !== null),
          });
          return {...queryRequest, ...result};
        }
        if (planningErrors.has(topic)) throw planningErrors.get(topic);
        const { tableFromDataSource, mappings, candidateTables } = selections.get(topic) ?? await selectHistory(topic);
        if (!candidateTables.length) {
          return {
            ...queryRequest,
            topic,
            error: "No QuestDB table mapping found.",
            data: null,
            columns: null,
            sql: null,
            stats: null,
          };
        }

        const parsedPath = { ...parseUnsPath(topic), captureSessionId };
        return await readAvailableHistory({
          tables: candidateTables, mappings, allowMissingRetained: !tableFromDataSource && transform !== "delta", signal,
        }, async (tables, missingTables) => {
          const group = groups.get(topic);
          const { source, schema: tableSchema } = group
            ? { source: tables[0]!, schema: group.schema }
            : combineHistorySchemas(tables, await mapHistoryRequests(tables, 1, name =>
                readHistory([name], "schema", () => getTableSchema(questdb, name, signal)), signal), mappings);
          assertHistoryTransform(source, transform);
          const tableColumns = tableSchema.columns;
          const entityStorage = detectEntityStorageSchema(tableColumns);
          if (queryRequest.entitySelectorIndex !== null && entityStorage.mode === "partial") {
            throw new Error(
              `QuestDB table '${tables[0]}' has a partial stable identity schema; missing ${entityStorage.missingColumns.join(", ")}.`,
            );
          }
          const temporal = resolveTemporalStrategy(tableColumns, timeField);
          let sampling: HistorySamplingInfo;
          let compactCounter = false;
          let sql: string;
          if (summaryOnly) {
            sampling = { mode: "summary" };
            sql = buildSummarySql(source, parsedPath, range, temporal, tableColumns);
          } else if (sampledRequested) {
            const metricColumn = resolveMetricColumn(tableSchema, parsedPath, requestedMetricColumn);
            const unitColumn = resolveUnitColumn(tableSchema, metricColumn);
            const bucketRange = queryRequest.crossBindingSample ? requestedRange : range;
            const bucketMs = requestedBucketMs ?? deriveBucketMs(bucketRange, requestedMaxPoints!);
            const bucketAggregate: AggregateMode = transform === "delta" ? "sum" : aggregate;
            sampling = {
              mode: "bucketed",
              requestedMaxPoints,
              bucketMs,
              aggregate: bucketAggregate,
              transform,
              ...(transform === "delta" ? limits.has(topic) ? { counterLimits: limits.get(topic) } : { counterResetPolicy } : {}),
              metricColumn,
              unitColumn,
              ...(transform === "delta" ? { boundaryMode: "interpolated" as const } : {}),
            };
            if (group) {
              sql = group.sql;
              compactCounter = true;
            } else if (transform === "delta") {
              const rawSql = buildSourceSql(
                source,
                parsedPath,
                counterBoundarySourceRange(range, bucketMs),
                dedupeRequested,
                tableColumns,
                temporal,
                [metricColumn, ...(unitColumn ? [unitColumn] : [])],
              );
              sql = compactCounterSql(rawSql, temporal, metricColumn, unitColumn, bucketMs, limits.get(topic), tableSchema);
              compactCounter = sql !== rawSql;
            } else {
              const entitySelector = queryRequest.entitySelectorIndex === null
                ? null
                : entityPlan?.selectors[queryRequest.entitySelectorIndex] ?? null;
              const sourceSql = entityStorage.mode === "identity-aware" && entitySelector
                ? buildEntitySourceSql(
                    source,
                    entitySelector.stableEntityId,
                    parsedPath,
                    range,
                    dedupeRequested,
                    tableSchema,
                    temporal,
                    [metricColumn, ...(unitColumn ? [unitColumn] : [])],
                  )
                : buildSourceSql(
                    source,
                    parsedPath,
                    range,
                    dedupeRequested,
                    tableColumns,
                    temporal,
                    [metricColumn, ...(unitColumn ? [unitColumn] : [])],
                  );
              sql = queryRequest.crossBindingSample
                ? buildEntityBucketPartialSql(sourceSql, temporal, metricColumn, unitColumn, bucketMs)
                : buildBucketSql(sourceSql, temporal, metricColumn, unitColumn, aggregate, bucketMs, requestedMetricColumn);
            }
          } else {
            if (transform === "delta") {
              const metricColumn = resolveMetricColumn(tableSchema, parsedPath, requestedMetricColumn);
              const unitColumn = resolveUnitColumn(tableSchema, metricColumn);
              const sourceSql = buildSourceSql(
                source,
                parsedPath,
                range,
                dedupeRequested,
                tableColumns,
                temporal,
                [metricColumn, ...(unitColumn ? [unitColumn] : [])],
              );
              const deltaSourceSql = buildCounterDeltaSourceSql(
                sourceSql,
                temporal,
                metricColumn,
                unitColumn,
                counterResetPolicy,
                requestedMetricColumn,
              );
              sampling = { mode: "raw", transform, counterResetPolicy, metricColumn, unitColumn };
              sql = buildCounterDeltaRawSql(deltaSourceSql, limit);
            } else {
              sampling = { mode: "raw", transform };
              const entitySelector = queryRequest.entitySelectorIndex === null
                ? null
                : entityPlan?.selectors[queryRequest.entitySelectorIndex] ?? null;
              sql = entityStorage.mode === "identity-aware" && entitySelector
                ? buildEntityDataSql(
                    source,
                    entitySelector.stableEntityId,
                    parsedPath,
                    range,
                    limit,
                    dedupeRequested,
                    tableSchema,
                    temporal,
                  )
                : buildDataSql(source, parsedPath, range, limit, dedupeRequested, tableColumns, temporal);
            }
          }

          const rawResult = group ? await group.read() : await readHistory(tables, "query", () => queryQuestDb(questdb, sql, signal));
          const result = sampling.mode === "bucketed" && sampling.transform === "delta"
            ? buildBoundaryCounterDeltaResponse(
                rawResult,
                sql,
                range,
                temporal,
                sampling.metricColumn,
                sampling.unitColumn,
                sampling.bucketMs,
                sampling.counterResetPolicy ?? DEFAULT_COUNTER_RESET_POLICY,
                requestedMetricColumn,
                limits.get(topic),
                compactCounter,
              )
            : rawResult;
          const scanRowCount = extractScanRowCount(result.raw);
          if (scanRowCount !== null && scanRowCount > questdb.maxScanRows) {
            throw new HttpError(
              413,
              `Query scan cost exceeded maxScanRows (${questdb.maxScanRows}). Narrow path/time-range or reduce requested scope.`,
            );
          }

          return {
            ...queryRequest,
            topic,
            error: null,
            data: result.data,
            columns: Array.isArray(result.raw["columns"])
              ? (result.raw["columns"] as Array<{ name?: unknown }>)
                  .map((column) => typeof column?.name === "string" ? column.name : "")
                  .filter(Boolean)
              : sampling.mode === "raw" ? buildDataColumnList(tableColumns) : [],
            sql,
            stats: {
              table: tables.length === 1 ? tables[0] : null,
              history: historySourceMetadata(tables, mappings, missingTables),
              limit,
              from: range.from,
              to: range.to,
              summaryOnly,
              transform,
              counterResetPolicy: transform === "delta" && !limits.size ? counterResetPolicy : undefined,
              rowCount: result.data?.length ?? 0,
              scanRowCount,
              sampling: sampling.mode === "bucketed"
                ? { ...sampling, returnedPoints: result.data?.length ?? 0 }
                : sampling,
              entityStorage,
              truncated: sampling.mode === "raw" && (result.data?.length ?? 0) >= limit,
              // Keep the QuestDB column names so batch clients can map row arrays.
              raw: {
                columns: Array.isArray(result.raw["columns"])
                  ? result.raw["columns"]
                  : [],
              },
            },
          };
        });
      } catch (err) {
        const publicError = err instanceof HttpError || err instanceof CatchallParameterError || err instanceof HistorySourceError || err instanceof HistoryReadError || err instanceof QueryWorkloadError || err instanceof QuestDbQueryError;
        const message = publicError ? err.message : "History query failed.";
        return { ...queryRequest, topic, error: message, data: null, columns: null, sql: null, stats: null, status: publicError ? err.status : 500, ...((err instanceof HistoryReadError || err instanceof HistorySourceError) && err.diagnostic ? { diagnostic: err.diagnostic } : {}) };
      }
    }, signal,
  );

  const topicResults = results
    .filter((result) => result.entitySelectorIndex === null)
    .map(({ entitySelectorIndex: _selector, bindingRevision: _revision, bindingDigest: _digest, range: _range, ...result }) => result);
  const entityResults = (entityPlan?.selectors ?? []).map((selector, selectorIndex) => {
    const segments = results.filter((result) => result.entitySelectorIndex === selectorIndex);
    const failed = segments.find((segment) => segment.error !== null);
    const successful = segments.filter((segment) => segment.error === null && Array.isArray(segment.data));
    let merged: ReturnType<typeof mergeEntityHistoryRows> = { columns: [], rows: [], duplicatesRemoved: 0 };
    let mergeError: string | null = null;
    if (!failed) {
      try {
        const mergeSegments = successful.map((segment) => ({
          columns: segment.columns ?? [],
          rows: segment.data as unknown[][],
        }));
        if (sampledRequested && selector.intervals.length > 1) {
          merged = mergeEntityBucketRows(
            mergeSegments,
            aggregate,
            requestedMetricColumn,
            successful.some((segment) =>
              segment.stats?.sampling.mode === "bucketed"
              && segment.stats.sampling.unitColumn !== null),
          );
        } else if (sampledRequested && successful.length === 1) {
          merged = {
            columns: [...(successful[0]!.columns ?? [])],
            rows: [...(successful[0]!.data as unknown[][])],
            duplicatesRemoved: 0,
          };
        } else {
          merged = mergeEntityHistoryRows(mergeSegments, limit);
        }
      } catch (error) {
        mergeError = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      stableEntityId: selector.stableEntityId,
      attributePath: selector.attributePath,
      status: selector.status,
      error: failed?.error ?? mergeError,
      data: failed || mergeError ? null : merged.rows,
      columns: failed || mergeError ? null : merged.columns,
      duplicatesRemoved: merged.duplicatesRemoved,
      segments: segments.map((segment) => ({
        topic: segment.topic,
        from: segment.range.from,
        to: segment.range.to,
        bindingRevision: segment.bindingRevision,
        bindingDigest: segment.bindingDigest,
        toExclusive: segment.range.toExclusive === true,
        error: segment.error,
        sql: segment.sql,
        ...(segment.stats && "history" in segment.stats && segment.stats.history.missingTables ? { history: segment.stats.history } : {}),
        rowCount: Array.isArray(segment.data) ? segment.data.length : 0,
      })),
    };
  });

  const payload = {
    results: topicResults,
    entityResults,
    stats: {
      requested: topics.length,
      requestedEntities: entitySelectors.length,
      succeeded: topicResults.filter(r => r.error === null).length,
      failed: topicResults.filter(r => r.error !== null).length,
      succeededEntities: entityResults.filter(r => r.error === null && r.status === "resolved").length,
      failedEntities: entityResults.filter(r => r.error !== null).length,
      unresolvedEntities: entityResults.filter(r => r.status === "not-found").length,
      bindingSource: entityPlan?.bindingSource ?? null,
      bindingConsistency: entityPlan ? bindingConsistency : null,
      from: requestedRange.from,
      to: requestedRange.to,
      transform,
      counterResetPolicy: transform === "delta" && !limits.size ? counterResetPolicy : undefined,
    },
  };
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > questdb.maxResponseBytes) {
    throw new HttpError(
      413,
      `Response exceeds maxResponseBytes (${questdb.maxResponseBytes}). Reduce limit, selectors, or time-range.`,
    );
  }
  res.status(200).json(payload);
}

// Owned runtime initialization is awaited after all module-level declarations.

// ─── End Last-Value Cache ───────────────────────────────────────────────────

type MappingResolverConfig = {
  controllerGraphqlUrl: string | null;
  tokenProvider: AccessTokenProvider;
};

type TableSchemaCacheEntry = {
  schema: TableSchema;
  fetchedAt: number;
};
type TemporalStrategy = {
  mode: "timestamp" | "interval";
  fromColumn: string;
  toColumn: string;
  orderBy: string;
};

const mappingCache = new QuestDbMappingCache({
  onError: () => logger.warn("QuestDB mapping refresh unavailable; retaining the last valid snapshot."),
});
const jwksCache: { keys: JwkKey[]; fetchedAt: number } = { keys: [], fetchedAt: 0 };
const JWKS_TTL_MS = 5 * 60_000;
const tableSchemaCache = new Map<string, TableSchemaCacheEntry>();
const TABLE_COLUMNS_TTL_MS = 60_000;

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function resolveTableFromController(topic: string, cfg: MappingResolverConfig): Promise<string | null> {
  return mappingCache.resolve(topic, signal => fetchQuestDbMappings(cfg, signal));
}

async function resolveHistoryFromController(topic: string, cfg: MappingResolverConfig): Promise<QuestDbMappingEntry[]> {
  return mappingCache.resolveHistory(topic, signal => fetchQuestDbMappings(cfg, signal));
}

async function fetchQuestDbMappings(cfg: MappingResolverConfig, signal: AbortSignal): Promise<QuestDbMappingEntry[]> {
  if (!cfg.controllerGraphqlUrl) return [];
  const token = await cfg.tokenProvider.getAccessToken();
  signal.throwIfAborted();
  if (!token) throw new Error("Controller authentication unavailable");
  const response = await fetch(cfg.controllerGraphqlUrl, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: QUESTDB_HISTORY_MAPPINGS_QUERY }),
  });
  const payload = await response.json() as {
    data?: { QuestDBMappings?: QuestDbMappingEntry[] | null } | null;
    errors?: Array<{ message?: string }>;
  };
  if (!response.ok || payload.errors?.length || !Array.isArray(payload.data?.QuestDBMappings)) {
    throw new Error("Controller mapping query unavailable");
  }
  return payload.data.QuestDBMappings.filter((entry): entry is QuestDbMappingEntry =>
    !!entry && typeof entry === "object" &&
    (entry.topicPrefix == null || typeof entry.topicPrefix === "string") &&
    (entry.tableName == null || typeof entry.tableName === "string") &&
    (entry.tablePrefix == null || typeof entry.tablePrefix === "string") &&
    ["dataGroup", "suffix", "questdbUrl", "processName", "packageName", "version", "updatedAt"].every(field => entry[field as keyof QuestDbMappingEntry] == null || typeof entry[field as keyof QuestDbMappingEntry] === "string"));
}

function parseProjectExtras(config: { authorization?: unknown; questdb?: unknown; catchAll?: unknown; lastValueCache?: unknown; dataSources?: unknown }): {
  authorization: ProjectExtras["authorization"];
  questdb: QuestDbConfig;
  catchAll: CatchAllConfig;
  lastValueCache: ProjectExtras["lastValueCache"];
  dataSources: DataSourceConfig[];
} {
  const parsed = projectExtrasSchema.safeParse({ authorization: config.authorization, questdb: config.questdb, catchAll: config.catchAll, lastValueCache: config.lastValueCache, dataSources: config.dataSources });
  if (!parsed.success) {
    const details = parsed.error.issues
      .map(issue => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    const message = `Invalid questdb/catchAll configuration: ${details}`;
    logger.error(message);
    throw new Error(message);
  }

  const { questdb } = parsed.data;
  if (typeof questdb.url !== "string" || typeof questdb.username !== "string" || typeof questdb.password !== "string") {
    throw new Error("QuestDB configuration secret references must be resolved before the service starts.");
  }

  return {
    ...parsed.data,
    questdb: {
      ...questdb,
      url: questdb.url,
      username: questdb.username,
      password: questdb.password,
    },
  };
}

function normalizeBasePath(pathValue: string): string {
  const trimmed = pathValue.trim();
  if (!trimmed.startsWith("/")) return `/${trimmed}`;
  return trimmed.replace(/\/+$/, "") || "/";
}

function normalizeTopicPath(rawPath: string, basePath: string): string {
  const stripLeading = (value: string) => value.replace(/^\/+/, "");
  const base = stripLeading(basePath);
  let cleaned = stripLeading(rawPath);
  if (cleaned.startsWith(base)) {
    cleaned = cleaned.slice(base.length);
  }
  cleaned = cleaned.replace(/^\/+/, "").replace(/\/+$/, "");
  cleaned = cleaned.replace(/^api\/catchall\//, "");
  cleaned = cleaned.replace(/^catchall\//, "");
  try {
    return decodeURIComponent(cleaned);
  } catch {
    return cleaned;
  }
}

function extractQueryParams(req: UnsEvents["apiGetEvent"]["req"]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};

  const addValue = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      if (value.length > 0) merged[key] = value[0];
      return;
    }
    merged[key] = value;
  };

  if (req?.query && typeof req.query === "object") {
    for (const [key, value] of Object.entries(req.query as Record<string, unknown>)) {
      addValue(key, value);
    }
  }

  const parseFromUrl = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const idx = raw.indexOf("?");
    if (idx < 0) return;
    const qs = raw.slice(idx + 1);
    if (!qs.length) return;
    const params = new URLSearchParams(qs);
    for (const [key, value] of params.entries()) {
      if (!(key in merged)) merged[key] = value;
    }
  };

  parseFromUrl(req?.originalUrl);
  parseFromUrl(req?.url);
  return merged;
}

type ParsedPath = {
  fullPath: string;
  captureSessionId?: string | undefined;
  topic?: string | undefined;
  asset?: string | undefined;
  objectType?: string | undefined;
  objectId?: string | undefined;
  attribute?: string | undefined;
};

function parseUnsPath(path: string): ParsedPath {
  const cleaned = path.replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (!parts.length) return { fullPath: cleaned };
  const attribute = parts.pop();
  const objectId = parts.pop();
  const objectType = parts.pop();
  const asset = parts.pop();
  const topic = parts.join("/");
  return {
    fullPath: cleaned,
    topic: topic || undefined,
    asset: asset || undefined,
    objectType: objectType || undefined,
    objectId: objectId || undefined,
    attribute: attribute || undefined,
  };
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  const num = toNumber(value);
  if (num === null) return fallback;
  return Math.min(max, Math.max(1, Math.floor(num)));
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "1" || v === "true" || v === "yes";
  }
  return false;
}

function hasQueryValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function parsePositiveIntegerParam(value: unknown, paramName: string): number | null {
  if (!hasQueryValue(value)) return null;
  const numericValue = toNumber(value);
  if (numericValue === null || !Number.isInteger(numericValue) || numericValue <= 0) {
    throw new HttpError(400, `Invalid query param: ${paramName} (must be a positive integer)`);
  }
  return numericValue;
}

function parseOptionalColumnParam(value: unknown, paramName: string): string | null {
  if (!hasQueryValue(value)) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, `Invalid query param: ${paramName} (must be a column name)`);
  }
  const trimmed = value.trim();
  if (!trimmed || !/^[a-zA-Z0-9_]+$/.test(trimmed)) {
    throw new HttpError(400, `Invalid query param: ${paramName} (must be a column name)`);
  }
  return trimmed;
}

function parseTimeFieldPreference(value: unknown): TimeFieldPreference {
  if (value === undefined || value === null) return "auto";
  if (typeof value !== "string") {
    throw new HttpError(400, "Invalid query param: timeField (allowed: auto|timestamp|interval)");
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) return "auto";
  if (normalized === "auto") return "auto";
  if (normalized === "timestamp" || normalized === "interval") return normalized;
  throw new HttpError(400, "Invalid query param: timeField (allowed: auto|timestamp|interval)");
}

function parseAggregateMode(value: unknown): AggregateMode | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "Invalid query param: aggregate (allowed: avg|min|max|last|sum|count)");
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (
    normalized === "avg" ||
    normalized === "min" ||
    normalized === "max" ||
    normalized === "last" ||
    normalized === "sum" ||
    normalized === "count"
  ) {
    return normalized;
  }
  throw new HttpError(400, "Invalid query param: aggregate (allowed: avg|min|max|last|sum|count)");
}

function parseHistoryTransformMode(value: unknown): HistoryTransformMode {
  if (value === undefined || value === null) return DEFAULT_HISTORY_TRANSFORM;
  if (typeof value !== "string") {
    throw new HttpError(400, "Invalid query param: transform (allowed: raw|delta)");
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "raw") return "raw";
  if (normalized === "delta") return "delta";
  throw new HttpError(400, "Invalid query param: transform (allowed: raw|delta)");
}

function parseCounterResetPolicy(value: unknown): CounterResetPolicy {
  if (value === undefined || value === null) return DEFAULT_COUNTER_RESET_POLICY;
  if (typeof value !== "string") {
    throw new HttpError(400, "Invalid query param: counterResetPolicy (allowed: new-value|null)");
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "new-value") return "new-value";
  if (normalized === "null") return "null";
  if (normalized === "rollover") {
    throw new HttpError(400, "For bucket rollover use counterRollover and counterMaxGapMs instead of counterResetPolicy.");
  }
  throw new HttpError(400, "Invalid query param: counterResetPolicy (allowed: new-value|null)");
}

function estimateBucketCount(fromMs: number, toMs: number, bucketMs: number): number {
  return Math.floor(toMs / bucketMs) - Math.floor(fromMs / bucketMs) + 1;
}

function deriveBucketMs(range: TimeRange, maxPoints: number): number {
  const fromMs = new Date(range.from!).getTime();
  const toMs = new Date(range.to!).getTime();
  let bucketMs = Math.max(1, Math.ceil((toMs - fromMs + 1) / maxPoints));
  while (estimateBucketCount(fromMs, toMs, bucketMs) > maxPoints) {
    bucketMs += 1;
  }
  return bucketMs;
}

function resolveTemporalStrategy(columns: Set<string>, preference: TimeFieldPreference): TemporalStrategy {
  return resolveTemporalStrategyFromSchema({ columns, orderedColumns: [], columnTypes: new Map() }, preference);
}

function resolvePointTimeColumn(columns: Set<string>): "time" | "timestamp" | null {
  return resolvePointTimeColumnFromSchema({
    columns,
    orderedColumns: [],
    columnTypes: new Map(),
  });
}

function normalizeRange(from: unknown, to: unknown, cfg: QuestDbConfig, maxLookbackHoursOverride?: number): TimeRange {
  const maxLookbackHours = maxLookbackHoursOverride ?? cfg.maxLookbackHours;
  const maxWindowMs = maxLookbackHours * 60 * 60 * 1000;
  const defaultWindowMs = cfg.defaultLookbackHours * 60 * 60 * 1000;
  const parse = (value: unknown): Date | null => {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  };
  const hasValue = (value: unknown): boolean => {
    if (value === undefined || value === null) return false;
    if (typeof value === "string") return value.trim().length > 0;
    return true;
  };
  const fromProvided = hasValue(from);
  const toProvided = hasValue(to);

  let fromDate = parse(from);
  let toDate = parse(to);
  if (fromProvided && !fromDate) {
    throw new HttpError(400, "Invalid query param: from (must be ISO timestamp/date)");
  }
  if (toProvided && !toDate) {
    throw new HttpError(400, "Invalid query param: to (must be ISO timestamp/date)");
  }

  if (!toDate) toDate = new Date();
  if (!fromDate) fromDate = new Date(toDate.getTime() - defaultWindowMs);

  if (fromDate.getTime() > toDate.getTime()) {
    [fromDate, toDate] = [toDate, fromDate];
  }

  const span = toDate.getTime() - fromDate.getTime();
  const range: TimeRange = { from: fromDate.toISOString(), to: toDate.toISOString() };
  if (span > maxWindowMs) {
    if (fromProvided || toProvided) {
      throw new HttpError(
        400,
        `Requested time-range exceeds maxLookbackHours (${maxLookbackHours}h). Reduce from/to window.`,
      );
    }
    const adjustedFrom = new Date(toDate.getTime() - maxWindowMs);
    range.from = adjustedFrom.toISOString();
    range.note = "Window truncated to maxLookbackHours.";
  }
  return range;
}

function sanitizeTable(table: string): string | null {
  const trimmed = table.trim();
  if (!trimmed) return null;
  return /^[a-zA-Z0-9_-]+$/.test(trimmed) ? trimmed : null;
}

function escapeLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function buildDedupePartitionColumns(columns: Set<string>): string[] {
  const preferredPartition = ["topic", "asset", "objectType", "objectId", "attribute", "intervalStart", "intervalEnd"];
  const selected = preferredPartition.filter(column => columns.has(column));
  if (columns.has(HISTORY_SOURCE_COLUMN)) selected.push(HISTORY_SOURCE_COLUMN);
  if (selected.length) return selected;
  return ["topic", "asset", "objectType", "objectId", "attribute"].filter(column => columns.has(column));
}

function canApplyDedupe(dedupeRequested: boolean, columns: Set<string>): boolean {
  if (!dedupeRequested) return false;
  if (!resolvePointTimeColumn(columns)) return false;
  return buildDedupePartitionColumns(columns).length > 0;
}

function isNumericQuestDbType(typeName: string | undefined): boolean {
  if (!typeName) return false;
  return NUMERIC_QUESTDB_TYPES.has(typeName.trim().toUpperCase());
}

function resolveMetricColumn(schema: TableSchema, parsed: ParsedPath, requestedColumn: string | null = null): string {
  if (requestedColumn) {
    if (!schema.columns.has(requestedColumn)) {
      throw new HttpError(400, `Requested metric column '${requestedColumn}' does not exist in this QuestDB table.`);
    }
    if (!isNumericQuestDbType(schema.columnTypes.get(requestedColumn))) {
      throw new HttpError(400, `Requested metric column '${requestedColumn}' is not numeric.`);
    }
    return requestedColumn;
  }

  const attributeCandidate = parsed.attribute?.trim();
  if (
    attributeCandidate &&
    schema.columns.has(attributeCandidate) &&
    isNumericQuestDbType(schema.columnTypes.get(attributeCandidate))
  ) {
    return attributeCandidate;
  }
  if (schema.columns.has("numberValue") && isNumericQuestDbType(schema.columnTypes.get("numberValue"))) {
    return "numberValue";
  }
  if (schema.columns.has("value") && isNumericQuestDbType(schema.columnTypes.get("value"))) {
    return "value";
  }

  const numericCandidates = schema.orderedColumns.filter(
    column => !NON_VALUE_COLUMNS.has(column) && isNumericQuestDbType(schema.columnTypes.get(column)),
  );
  if (numericCandidates.length === 1) {
    return numericCandidates[0]!;
  }
  if (!numericCandidates.length) {
    throw new HttpError(
      400,
      "Sampled requests require a numeric value column. Expected numberValue, value, or exactly one numeric data column.",
    );
  }
  throw new HttpError(
    400,
    "Sampled requests are ambiguous for this table. Add a single numeric value column or expose a dedicated numeric attribute.",
  );
}

function resolveUnitColumn(schema: TableSchema, metricColumn: string | null = null): string | null {
  if (metricColumn) {
    const lowerCompanion = `${metricColumn}_uom`;
    const upperCompanion = `${metricColumn}_UOM`;
    if (schema.columns.has(lowerCompanion)) return lowerCompanion;
    if (schema.columns.has(upperCompanion)) return upperCompanion;
  }
  if (schema.columns.has("uom")) return "uom";
  if (schema.columns.has("unit")) return "unit";
  return null;
}

function buildWhere(parsed: ParsedPath, range: TimeRange, temporal: TemporalStrategy, columns: Set<string>): string {
  const parts = buildPathPredicates(parsed, columns);
  const sessionPredicate = captureSessionPredicate(parsed.captureSessionId, columns);
  if (sessionPredicate) parts.push(sessionPredicate);
  if (range.from) {
    parts.push(`${quoteIdentifier(temporal.toColumn)} >= ${escapeLiteral(range.from)}`);
  }
  if (range.to) {
    const operator = range.toExclusive ? "<" : "<=";
    parts.push(`${quoteIdentifier(temporal.fromColumn)} ${operator} ${escapeLiteral(range.to)}`);
  }
  return parts.join(" AND ");
}

function buildDataSql(
  table: HistoryTableSource,
  parsed: ParsedPath,
  range: TimeRange,
  limit: number,
  dedupe: boolean,
  columns: Set<string>,
  temporal: TemporalStrategy,
): string {
  const where = buildWhere(parsed, range, temporal, columns);
  const selectColumns = buildDataColumnList(columns).map(quoteIdentifier).join(", ");
  const partitionColumns = buildDedupePartitionColumns(columns).map(quoteIdentifier).join(", ");
  const tableId = historyTableRelation(table, where, temporal.fromColumn);
  const canDedupe = canApplyDedupe(dedupe, columns);
  const pointTimeColumn = resolvePointTimeColumn(columns);
  if (canDedupe) {
    return `
      SELECT * FROM (
        SELECT ${selectColumns}
        FROM ${tableId}
        WHERE ${where}
        LATEST ON ${quoteIdentifier(pointTimeColumn!)} PARTITION BY ${partitionColumns}
      )
      ORDER BY ${temporal.orderBy}
      LIMIT ${limit}
    `;
  }
  return `
    SELECT ${selectColumns}
    FROM ${tableId}
    WHERE ${where}
    ORDER BY ${temporal.orderBy}
    LIMIT ${limit}
  `;
}

function buildSourceSql(
  table: HistoryTableSource,
  parsed: ParsedPath,
  range: TimeRange,
  dedupe: boolean,
  columns: Set<string>,
  temporal: TemporalStrategy,
  requestedColumns: string[],
): string {
  const where = buildWhere(parsed, range, temporal, columns);
  const tableId = historyTableRelation(table, where, temporal.fromColumn);
  const canDedupe = canApplyDedupe(dedupe, columns);
  const pointTimeColumn = resolvePointTimeColumn(columns);
  const selectedColumns = Array.from(
    new Set(
      requestedColumns
        .concat([temporal.fromColumn, temporal.toColumn])
        .concat(canDedupe && pointTimeColumn ? [pointTimeColumn, ...buildDedupePartitionColumns(columns)] : [])
        .filter(column => columns.has(column)),
    ),
  );
  const selectColumns = selectedColumns.map(quoteIdentifier).join(", ");
  if (canDedupe) {
    const partitionColumns = buildDedupePartitionColumns(columns).map(quoteIdentifier).join(", ");
    return `
      SELECT ${selectColumns}
      FROM ${tableId}
      WHERE ${where}
      LATEST ON ${quoteIdentifier(pointTimeColumn!)} PARTITION BY ${partitionColumns}
    `;
  }
  return `
    SELECT ${selectColumns}
    FROM ${tableId}
    WHERE ${where}
  `;
}

function buildSummarySql(
  table: HistoryTableSource,
  parsed: ParsedPath,
  range: TimeRange,
  temporal: TemporalStrategy,
  columns: Set<string>,
): string {
  const where = buildWhere(parsed, range, temporal, columns);
  const startColumn = quoteIdentifier(temporal.fromColumn);
  const endColumn = quoteIdentifier(temporal.toColumn);
  const numberValueColumn = columns.has("numberValue") ? quoteIdentifier("numberValue") : null;
  const numericAggregates = numberValueColumn
    ? `
      min(${numberValueColumn}) AS minNumber,
      max(${numberValueColumn}) AS maxNumber,
      avg(${numberValueColumn}) AS avgNumber,
      first(${numberValueColumn}) AS firstNumber,
      last(${numberValueColumn}) AS lastNumber`
    : `
      null AS minNumber,
      null AS maxNumber,
      null AS avgNumber,
      null AS firstNumber,
      null AS lastNumber`;
  return `
    SELECT
      count() AS rows,
      min(${startColumn}) AS firstTimestamp,
      max(${endColumn}) AS lastTimestamp,
      ${numericAggregates}
    FROM ${historyTableRelation(table, where, temporal.fromColumn)}
    WHERE ${where}
  `;
}

function buildAggregateExpression(metricColumn: string, aggregate: AggregateMode): string {
  const metricId = quoteIdentifier(metricColumn);
  switch (aggregate) {
    case "avg":
      return `avg(${metricId})`;
    case "min":
      return `min(${metricId})`;
    case "max":
      return `max(${metricId})`;
    case "last":
      return `last(${metricId})`;
    case "sum":
      return `sum(${metricId})`;
    case "count":
      return "count()";
  }
}

function buildBucketSql(
  sourceSql: string,
  temporal: TemporalStrategy,
  metricColumn: string,
  unitColumn: string | null,
  aggregate: AggregateMode,
  bucketMs: number,
  outputMetricColumn: string | null = null,
  envelope = false,
): string {
  const timeBucketExpression = `timestamp_floor('${bucketMs}T', ${quoteIdentifier(temporal.fromColumn)})`;
  const aggregateExpression = buildAggregateExpression(metricColumn, aggregate);
  const selectParts = [
    `${timeBucketExpression} AS timestamp`,
    `${aggregateExpression} AS value`,
  ];
  if (outputMetricColumn && outputMetricColumn !== "value") {
    selectParts.push(`${aggregateExpression} AS ${quoteIdentifier(outputMetricColumn)}`);
  }
  if (unitColumn) {
    selectParts.push(`last(${quoteIdentifier(unitColumn)}) AS uom`);
    const unitAlias = outputMetricColumn ? `${outputMetricColumn}_uom` : null;
    if (unitAlias && unitAlias !== "uom") {
      selectParts.push(`last(${quoteIdentifier(unitColumn)}) AS ${quoteIdentifier(unitAlias)}`);
    }
  }
  if (envelope) selectParts.push(`min(${quoteIdentifier(metricColumn)}) AS bucketMin`, `max(${quoteIdentifier(metricColumn)}) AS bucketMax`);
  return `
    SELECT ${selectParts.join(", ")}
    FROM (${sourceSql})
    GROUP BY ${timeBucketExpression}
    ORDER BY 1 ASC
  `;
}

function buildCounterDeltaSourceSql(
  sourceSql: string,
  temporal: TemporalStrategy,
  metricColumn: string,
  unitColumn: string | null,
  resetPolicy: CounterResetPolicy,
  outputMetricColumn: string | null = null,
): string {
  const sourceTimestamp = quoteIdentifier(temporal.fromColumn);
  const sourceMetric = quoteIdentifier(metricColumn);
  const selectParts = [
    `${sourceTimestamp} AS "timestamp"`,
    `${sourceMetric} AS "counterValue"`,
    `lag(${sourceMetric}) OVER (ORDER BY ${sourceTimestamp} ASC) AS "previousCounterValue"`,
  ];
  if (unitColumn) {
    selectParts.push(`${quoteIdentifier(unitColumn)} AS "uom"`);
  }

  const counterValue = quoteIdentifier("counterValue");
  const previousCounterValue = quoteIdentifier("previousCounterValue");
  const deltaExpression = resetPolicy === "new-value"
    ? `CASE WHEN ${counterValue} >= ${previousCounterValue} THEN ${counterValue} - ${previousCounterValue} ELSE ${counterValue} END`
    : `CASE WHEN ${counterValue} >= ${previousCounterValue} THEN ${counterValue} - ${previousCounterValue} ELSE null END`;
  const outputParts = [
    `${quoteIdentifier("timestamp")} AS ${quoteIdentifier("timestamp")}`,
    `${deltaExpression} AS ${quoteIdentifier("value")}`,
  ];
  if (outputMetricColumn && outputMetricColumn !== "value") {
    outputParts.push(`${deltaExpression} AS ${quoteIdentifier(outputMetricColumn)}`);
  }
  if (unitColumn) {
    outputParts.push(`${quoteIdentifier("uom")} AS ${quoteIdentifier("uom")}`);
    const unitAlias = outputMetricColumn ? `${outputMetricColumn}_uom` : null;
    if (unitAlias && unitAlias !== "uom") {
      outputParts.push(`${quoteIdentifier("uom")} AS ${quoteIdentifier(unitAlias)}`);
    }
  }
  const resetFilter = resetPolicy === "null" ? `AND ${counterValue} >= ${previousCounterValue}` : "";

  return `
    SELECT ${outputParts.join(", ")}
    FROM (
      SELECT ${selectParts.join(", ")}
      FROM (${sourceSql})
    )
    WHERE ${previousCounterValue} IS NOT NULL
      AND ${counterValue} IS NOT NULL
      ${resetFilter}
  `;
}

function buildCounterDeltaRawSql(deltaSourceSql: string, limit: number): string {
  return `
    SELECT *
    FROM (${deltaSourceSql})
    ORDER BY ${quoteIdentifier("timestamp")} DESC
    LIMIT ${limit}
  `;
}

function buildCounterDeltaBucketSql(
  deltaSourceSql: string,
  unitColumn: string | null,
  bucketMs: number,
  outputMetricColumn: string | null = null,
): string {
  const timeBucketExpression = `timestamp_floor('${bucketMs}T', ${quoteIdentifier("timestamp")})`;
  const valueAggregate = `sum(${quoteIdentifier("value")})`;
  const selectParts = [
    `${timeBucketExpression} AS timestamp`,
    `${valueAggregate} AS value`,
  ];
  if (outputMetricColumn && outputMetricColumn !== "value") {
    selectParts.push(`${valueAggregate} AS ${quoteIdentifier(outputMetricColumn)}`);
  }
  if (unitColumn) {
    selectParts.push(`last(${quoteIdentifier("uom")}) AS uom`);
    const unitAlias = outputMetricColumn ? `${outputMetricColumn}_uom` : null;
    if (unitAlias && unitAlias !== "uom") {
      selectParts.push(`last(${quoteIdentifier("uom")}) AS ${quoteIdentifier(unitAlias)}`);
    }
  }
  return `
    SELECT ${selectParts.join(", ")}
    FROM (${deltaSourceSql})
    GROUP BY ${timeBucketExpression}
    ORDER BY 1 ASC
  `;
}

async function queryQuestDb(cfg: QuestDbConfig, sql: string, signal?: AbortSignal, purpose = "history"): Promise<{ data: unknown[]; raw: Record<string, unknown> }> {
  return queryQuestDbHttp(queryDiagnostics, cfg, sql, purpose, signal);
}

async function getTableSchema(cfg: QuestDbConfig, table: string, signal?: AbortSignal): Promise<TableSchema> {
  const now = Date.now();
  const cached = tableSchemaCache.get(table);
  if (cached && now - cached.fetchedAt < TABLE_COLUMNS_TTL_MS) {
    return cached.schema;
  }

  const result = await queryQuestDb(cfg, `SHOW COLUMNS FROM ${quoteIdentifier(table)}`, signal, "schema");
  const columns = new Set<string>();
  const orderedColumns: string[] = [];
  const columnTypes = new Map<string, string>();
  for (const row of result.data) {
    if (Array.isArray(row) && typeof row[0] === "string") {
      const columnName = row[0];
      columns.add(columnName);
      orderedColumns.push(columnName);
      if (typeof row[1] === "string") {
        columnTypes.set(columnName, row[1]);
      }
      continue;
    }
    if (row && typeof row === "object") {
      const rowObject = row as Record<string, unknown>;
      const columnName = rowObject["column"];
      if (typeof columnName === "string") {
        columns.add(columnName);
        orderedColumns.push(columnName);
        const columnType = rowObject["type"];
        if (typeof columnType === "string") {
          columnTypes.set(columnName, columnType);
        }
      }
    }
  }
  const schema = { columns, orderedColumns, columnTypes };
  tableSchemaCache.set(table, { schema, fetchedAt: now });
  return schema;
}

async function getTableColumns(cfg: QuestDbConfig, table: string): Promise<Set<string>> {
  const schema = await getTableSchema(cfg, table);
  return schema.columns;
}


async function validateCatchAllAccess(
  req: UnsEvents["apiGetEvent"]["req"],
  requestedTopic: string,
  authCfg: CatchAllAuthConfig,
): Promise<void> {
  const accessRules = await resolveCatchAllAccessRules(req, authCfg);
  validateCatchAllTopicAccess(requestedTopic, accessRules);
}

async function validateCatchAllAccessForTopics(
  req: UnsEvents["apiGetEvent"]["req"],
  requestedTopics: string[],
  authCfg: CatchAllAuthConfig,
): Promise<void> {
  const accessRules = await resolveCatchAllAccessRules(req, authCfg);
  for (const topic of requestedTopics) {
    validateCatchAllTopicAccess(topic, accessRules);
  }
}

async function resolveCatchAllAccessRules(
  req: UnsEvents["apiGetEvent"]["req"],
  authCfg: CatchAllAuthConfig,
): Promise<string[]> {
  const token = extractBearerToken(req?.headers?.["authorization"]);
  if (!token) {
    throw new HttpError(401, "Missing or invalid Authorization header");
  }

  let claims = verifiedRequestClaims.get(req);
  if (!claims) {
    claims = await authorizeBearer(token,value=>verifyTokenClaims(value,authCfg),authorizationStatus,authCfg);
    queryDiagnostics.authenticate(claims);
    verifiedRequestClaims.set(req, claims);
  }
  queryDiagnostics.authenticate(claims);
  const scopes = extractScopeSet(claims);
  if (!(scopes.has("read:uns") || scopes.has("uns:read") || scopes.has("read:*") || scopes.has("*"))) {
    throw new HttpError(403, "Missing required token scope: read:uns");
  }

  const accessRules = extractAccessRules(claims);
  if (!accessRules.length) {
    throw new HttpError(403, "Token does not contain path access rules.");
  }

  return accessRules;
}

function validateCatchAllTopicAccess(topic: string, accessRules: string[]): void {
  if (!isTopicAllowedByAccessRules(topic, accessRules)) {
    throw new HttpError(403, "Requested path is not allowed by token access rules.");
  }
}

function extractBearerToken(headerValue: unknown): string | null {
  if (typeof headerValue === "string") {
    if (!headerValue.startsWith("Bearer ")) return null;
    const token = headerValue.slice(7).trim();
    return token.length ? token : null;
  }
  if (Array.isArray(headerValue)) {
    return extractBearerToken(headerValue[0]);
  }
  return null;
}

async function verifyTokenClaims(token: string, authCfg: CatchAllAuthConfig): Promise<JwtClaims> {
  try {
    const decoded =
      authCfg.jwksWellKnownUrl !== undefined
        ? jwt.verify(token, await getPublicKeyFromJwks(token, authCfg), { algorithms: authCfg.algorithms ?? ["RS256"] })
        : jwt.verify(token, authCfg.jwtSecret!);
    if (!decoded || typeof decoded !== "object") {
      throw new HttpError(401, "Invalid token");
    }
    return decoded as JwtClaims;
  } catch {
    throw new HttpError(401, "Invalid token");
  }
}

function extractScopeSet(claims: JwtClaims): Set<string> {
  const scopes: string[] = [];
  if (typeof claims.scope === "string") scopes.push(...claims.scope.split(/\s+/));
  if (typeof claims.scopes === "string") scopes.push(...claims.scopes.split(/\s+/));
  if (Array.isArray(claims.scopes)) {
    const scopeValues = claims.scopes.filter((value: unknown): value is string => typeof value === "string");
    scopes.push(...scopeValues);
  }
  if (Array.isArray(claims.permissions)) {
    const permissionValues = claims.permissions.filter((value: unknown): value is string => typeof value === "string");
    scopes.push(...permissionValues);
  }

  const normalized = scopes.map(scope => scope.trim().toLowerCase()).filter(Boolean);
  return new Set(normalized);
}

function extractAccessRules(claims: JwtClaims): string[] {
  const fromAccessRules = Array.isArray(claims.accessRules)
    ? claims.accessRules.filter((rule: unknown): rule is string => typeof rule === "string")
    : [];
  const fromPathFilter = typeof claims.pathFilter === "string" ? [claims.pathFilter] : [];

  return [...fromAccessRules, ...fromPathFilter]
    .map(rule => rule.trim().replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
}

function extractScanRowCount(raw: Record<string, unknown>): number | null {
  const candidates = [raw["count"], raw["rowCount"], raw["rows"]].map(toNumber).filter((v): v is number => v !== null);
  if (!candidates.length) return null;
  return Math.max(...candidates);
}

async function getPublicKeyFromJwks(token: string, authCfg: CatchAllAuthConfig): Promise<string> {
  if (!authCfg.jwksWellKnownUrl) {
    throw new Error("JWKS configuration missing");
  }

  const decoded = jwt.decode(token, { complete: true }) as { header?: { kid?: string } } | null;
  const kid = decoded?.header?.kid;
  const keys = await fetchJwksKeys(authCfg.jwksWellKnownUrl);
  let jwk = kid ? keys.find(key => key.kid === kid) : undefined;

  if (!jwk && authCfg.activeKidUrl) {
    try {
      const response = await fetch(authCfg.activeKidUrl);
      if (response.ok) {
        const activeKid = (await response.text()).trim();
        jwk = keys.find(key => key.kid === activeKid);
      }
    } catch {
      // no-op
    }
  }

  if (!jwk && keys.length === 1) {
    jwk = keys[0];
  }
  if (!jwk) {
    throw new Error("Signing key not found in JWKS");
  }

  if (Array.isArray(jwk.x5c) && jwk.x5c.length > 0) {
    const firstCertificate = jwk.x5c[0];
    if (firstCertificate) {
      return certFromX5c(firstCertificate);
    }
  }
  if (jwk.kty === "RSA" && jwk.n && jwk.e) {
    const keyObj = createPublicKey({
      key: { kty: "RSA", n: jwk.n, e: jwk.e },
      format: "jwk",
    });
    return keyObj.export({ type: "spki", format: "pem" }).toString();
  }

  throw new Error("Unsupported JWK format");
}

async function fetchJwksKeys(url: string): Promise<JwkKey[]> {
  const now = Date.now();
  if (jwksCache.keys.length && now - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch JWKS (${response.status})`);
  }
  const payload = (await response.json()) as { keys?: unknown };
  const keys = Array.isArray(payload.keys)
    ? payload.keys.filter((k): k is JwkKey => !!k && typeof k === "object")
    : [];

  jwksCache.keys = keys;
  jwksCache.fetchedAt = now;
  return keys;
}

function certFromX5c(x5cValue: string): string {
  const pemBody = x5cValue.match(/.{1,64}/g)?.join("\n") ?? x5cValue;
  return `-----BEGIN CERTIFICATE-----\n${pemBody}\n-----END CERTIFICATE-----\n`;
}

function normalizeRequestPath(rawPath: string): string {
  const withLeadingSlash = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const collapsed = withLeadingSlash.replace(/\/{2,}/g, "/");
  const withoutTrailing = collapsed.replace(/\/+$/, "");
  return withoutTrailing || "/";
}

function isSwaggerDefinitionRequest(requestPath: string, configuredSwaggerPath: string | undefined): boolean {
  const normalizedConfigured = normalizeRequestPath(configuredSwaggerPath ?? "/uns-api-global/general-api/catchall-swagger.json");
  const normalizedRequest = normalizeRequestPath(requestPath);

  const knownSwaggerPaths = new Set<string>([
    normalizedConfigured,
    "/swagger",
    "/swagger.json",
    "/catchall-swagger.json",
  ]);

  if (knownSwaggerPaths.has(normalizedRequest)) {
    return true;
  }

  return normalizedRequest.endsWith("/catchall-swagger.json");
}


function validateReadCacheState(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length)
    throw Error("Unexpected state for the rebuildable read cache.");
}

if (!historyReader) await initLastValueCache();
await unsProxyProcess.prepareHandover(config.uns.instanceMode ?? "handover", config.uns.handover ?? true);
unsProxyProcess.enableMigrationDrain();
unsProxyProcess.installSignalHandlers();
