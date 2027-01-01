# uns-api-global

`uns-api-global` exposes authenticated REST endpoints for current and historical
Unified Namespace (UNS) data. It runs as an UNS OpenHub add-on, resolves topic
paths to QuestDB tables, and can combine persisted history with an MQTT-backed
last-value cache.

## Capabilities

- Query one UNS attribute by its full topic path.
- Fetch current values or time ranges for multiple topic paths.
- Return raw rows, summaries, or bucketed numeric series.
- Derive boundary-aware deltas from absolute counter history.
- Enforce `read:uns` scopes and path access rules.
- Publish service metadata and dependency health to the DataHub controller.

The default API base path is `/api/catchall`. Its OpenAPI document is registered
at `/uns-api-global/general-api/catchall-swagger.json`.

## Requirements

- Node.js 22 or newer
- pnpm 10
- An UNS OpenHub controller and MQTT broker
- QuestDB containing archived UNS data

## Configuration profiles

The service ships three topology-specific profiles. They contain no deployment
credentials or customer endpoints.

| Profile | Use it when | MQTT and QuestDB | Service credential |
| --- | --- | --- | --- |
| `config-development-host.json` | Running the service directly with `pnpm run dev` on the host | `localhost` | `UNS_SERVICE_TOKEN` from untracked `.env` |
| `config-development-podman.json` | Deploying through a local Podman OpenHub controller | Compose DNS: `mosquitto`, `questdb` | Controller-managed `UNS_SERVICE_TOKEN_FILE` |
| `config-production.json` | Creating a production controller instance | Compose/Runtime DNS: `mosquitto`, `questdb` | Controller-managed `/run` token file |

The Podman and production profiles intentionally share their internal network
names: in both cases the RTT process runs alongside the controller. The
production profile sets `uns.env` to `prod` and is only a safe starting point;
the controller copies it into a per-instance configuration that is retained
across add-on releases.

## Direct host development

```bash
corepack enable
pnpm install
cp config-development-host.json config.json
cp .env.example .env
# Set UNS_SERVICE_TOKEN in .env to a development machine token.
pnpm run dev
```

For a controller-managed local Podman or production installation, deploy the
add-on from **Micro services** and select the matching profile. Do not copy the
repository `.env` into that instance. `input` and `output` inherit all broker
settings from `infra`; add either section only to override a specific channel.

The QuestDB password has a separate lifecycle from the service credential: set
`QUESTDB_PASSWORD` in `.env` only for direct host development. A controller-managed
Podman or production process must receive it from the controller environment or its
approved secret provider, never from the profile or an instance `config.json`.

`config.json` and `.env` are intentionally ignored. A directly started development
process uses a dedicated machine token:

```bash
UNS_SERVICE_TOKEN=your-development-machine-token
QUESTDB_PASSWORD=quest
```

Controller authentication resolves the controller-managed `UNS_SERVICE_TOKEN_FILE`
first, then `UNS_SERVICE_TOKEN`, `uns.token`, and only then legacy
`uns.email`/`uns.password`. The legacy credentials are retained solely for bootstrap
or replacement of a development machine token; they are not part of either committed
configuration profile. None of the committed profiles requires an email or password.

For API authentication, configure `uns.jwksWellKnownUrl` (recommended). A local
standalone setup can alternatively provide `UNS_API_JWT_SECRET`; when those
HMAC tokens are not issued by the controller, explicitly choose the offline mode
described below. The controller status endpoint accepts controller-verifiable JWTs.

### Caller revocation (upgrade candidate)

Catch-all data reads, batch reads and protected runtime/diagnostic endpoints first
verify JWT signature and expiry on every request. They then check the caller's own
status with `POST <uns.rest>/auth/token-status`. This endpoint was introduced in
Controller **2.1.145**, but configured service access additionally requires a
Controller that advertises the authority capability described below. API calls
fail closed with HTTP 503 if the required capability is missing. Roll out and
verify the compatible Controller before this API candidate.

`authorization.mode` defaults to `controller`, with `statusCacheMs: 5000` (allowed
250–30000 ms). Only ordinary bearer tokens that the Controller explicitly confirms
as users may reuse a positive status until that cache expires. A revoked user can
therefore remain authorized until that expiry; JWT expiry still applies immediately.
Machine tokens, service tokens, catalog history broker tokens and tokens whose
principal type is unknown are checked on **every request**, without a positive cache
or cross-request coalescing. Their successful status must also contain
`configuredAccessAuthority: 2`, proving that the Controller enforces the configured
access contract; otherwise access fails closed with HTTP 503. An ordinary user
confirmed by `principalType: "user"` does not need that capability. Older
Controllers that provide neither the marker nor a principal type cannot safely
classify callers, so these calls also fail closed. Upgrade the Controller first.

Checks have a 1500 ms timeout, at most 16 concurrent calls, no waiting queue, 1024
cached user token digests and a one-second failure cooldown. Concurrent requests
for a token without service hints can share a check only when the Controller
confirms `user`; otherwise every follower checks its own status. Expired status is never
reused after authority failure. Revoked/deleted/inactive principals or changed
machine token versions are denied. The endpoint checks only the bearer itself.

Explicit `authorization.mode: "offline"` preserves standalone HMAC JWT validation
and emits a startup warning. An unmarked HMAC token is treated as a user; offline
mode cannot independently distinguish or revoke such identities before JWT expiry.
Tokens bearing service hints and all Controller/JWKS tokens still require live
Controller status, including in offline mode. There is no automatic offline
fallback on timeout, 404, bad JSON or database error.
The administrator diagnostics response includes non-secret authorization counters
and limits, without tokens or cache digests. These checks do not control MQTT
shutdown or the independent microservice lifecycle.

## Configuration

Read-only HTTP handlers explicitly track their work with UNS Kit's
`runReadOnlyRequest`. A disconnected reader does not leave an unknown write
outcome, but migration still waits for the handler and admitted SQL work to
settle. This is independent of the HTTP method: POST batch reads are also
read-only. Authorization, cancellation and query limits continue to apply.
Unknown effects from undeclared handlers remain blocked by the SDK.

The API pins published `@uns-kit/core` and `@uns-kit/api` 3.0.39 in its registry
lockfile. No local SDK overlay is required. An upgrade from SDK versions before
3.0.38 also crosses the documented MQTT format3 boundary: review the initial
stop-before-start transition, then use matching compatible peers for hot moves.
Never bypass a mixed-format refusal by changing the application contract label.

With `lastValueCache.enabled: true`, MQTT keeps current values in memory.
By default there is no startup scan. On a cold cache, `POST /api/catchall/batch/last`
recovers up to 20 missing history-enabled topics per request. Repeating the
same request rotates through remaining misses. A miss is not a zero or an
end-of-lifecycle event. Live values arriving during lookup take precedence.

For a numeric counter, request `{"topics":["enterprise/site/area/line/meter/main/import"],"transform":"delta"}`
on `POST /api/catchall/batch/last`. If MQTT delivered the first sample after a
restart, the API can recover the preceding reading on demand. It selects the
latest reading strictly before the live event time, even if the current sample
is already archived. The live value remains the source of truth. Repeated
requests reuse the recovered pair and apply the requested reset policy.

Only explicit delta requests use this recovery. They share the 20-topic budget
with other misses. No previous reading, a missing event time, different units
or disabled history leave the delta null. Ambiguous history sources return a
per-topic conflict. If another live sample arrives during recovery it takes
precedence. For example, 1,002 kWh in history followed by 1,010 kWh over MQTT
returns 8 kWh. This does not reconstruct individual steps during an outage.

Set `lastValueCache.seedOnStartup: true` only if you need a background
preload of every eligible topic. A stateful successor starts this optional
work after taking ownership. Releasing the source stops new seed lookups, waits for the already
admitted bounded reads, and rejects late seed writes. Existing cache values and
the shared SDK's accepted-work, ownership and uncertain-write checks remain in
force. This does not move persistent queues or guarantee an outage-free route.

Project-specific configuration is defined in
`src/config/project.config.extension.ts` and documented by
`config.schema.json`.

- `authorization` sets controller status checking or explicit offline JWT mode.
- `questdb` configures the QuestDB HTTP endpoint and safety limits.
- `dataSources` limits which MQTT topic filters may be queried or cached.
- `catchAll` controls the public paths and OpenAPI labels.
- `lastValueCache` controls MQTT-backed current-value caching.

More specific `dataSources` entries must precede broader matching patterns.
Set `history: false` and keep `cache: true` to serve live MQTT values while
disabling SQL history and latest-value recovery for that namespace, including
startup cache seeding. A missing live value remains a cache miss; it does not
start a database query. For example, a temporary source restriction can precede
the ordinary site rule:

```json
[
  { "topic": "enterprise/site/maintenance/#", "history": false, "cache": true },
  { "topic": "enterprise/site/#", "history": true, "cache": true }
]
```

Controller topic discovery shares one active refresh, with a five-second transport
deadline. Timeout or discovery failure keeps the previous subscriptions; a late
response cannot replace them. A still-pending credential/transport operation holds
the gate rather than accumulating new requests on each timer tick. Normal refresh
resumes after it settles. Reordered discovery rows do not change subscriptions;
only added or removed topics are sent to MQTT. Diagnostics report state transitions without raw server
response bodies or credentials.

Trigger/Capture registry refreshes also release their request signals and unread
response bodies on every outcome, including authorization denial. Denied access
still clears executable definitions. An optional synthetic loopback diagnostic is
available after building: `node --expose-gc scripts/test-registry-retention-local.mjs`.
It reports retained heap after 2,000 requests; it is not a CI memory threshold or
a production stability guarantee.

Regenerate the schema after changing the configuration contract:

```bash
pnpm run generate-config-schema
```

Refresh canonical UNS metadata from a controller with:

```bash
pnpm run sync-uns-schema
pnpm run sync-uns-metadata
```

## API overview

- `GET /api/catchall/{topicPath}` queries one full UNS attribute path.
- `POST /api/catchall/batch/last` returns the latest values for multiple paths.
- `POST /api/catchall/batch/range` returns range data for multiple paths.

Batch range work follows the effective per-process database allocation, including
any static deployment budget. Paths retain input order; source schemas are read
serially per path, and coalesced schema followers respect the waiting limit.
The shared query semaphore still bounds simultaneous callers. A genuinely full
or expired waiting queue returns a retryable per-path `503` rather than a generic
`500`. Existing path permissions, source validation, row/scan/response limits and
tuple/column response formats remain in effect. Disconnecting a range batch cancels its
active read and prevents unstarted paths from querying the database.

Latest-value fallback uses that same bounded per-request concurrency. Optional startup
cache warming admits one lookup at a time. Waiting interactive history is served
ahead of cache recovery, with one waiting latest-value recovery admitted after
two interactive turns to avoid starvation. Background warming uses the remaining
capacity. A user joining a shared startup lookup promotes that lookup without
duplicating or cancelling its SQL. Queue-full/queue-timeout failures are not
cached as a topic's data failure; misses, source conflicts and dependency failures
retain their cooldown. No query, queue, timeout or deployment limit is raised.
Already running SQL is not preempted: genuine saturation can still return `503`.
Disconnecting a latest-value batch prevents new lookups, while an admitted shared
lookup settles for its other callers and remains subject to its existing timeout.

Raw mode returns tuple rows with column metadata. `summaryOnly=true` returns a
full-range summary. `bucketMs` or `maxPoints` returns an ascending sampled
series, with `aggregate=avg|min|max|last|sum|count`.

### Identity history consistency

Batch range requests can address an Asset with `entitySelectors` containing its
`stableEntityId` and exact relative `attributePath`. A saved identity view should
send `bindingConsistency: "current"`: the API then obtains current temporal
bindings from the controller, bypassing both fresh-cache and stale-on-error
fallback. It still checks caller access to every resolved path before reading.
The bounded response acknowledges `stats.bindingConsistency: "current"` and
`stats.bindingSource: "controller"`. A controller outage fails the request.

Omitted/`cached` consistency preserves existing cache behavior. A client requiring
current authority must reject an absent or different acknowledgement from an
older runtime. This concerns identity binding consistency; it does not guarantee
that upstream observations have already reached the archive.

## Development

```bash
pnpm test
pnpm run typecheck
pnpm run build
pnpm run verify
```

The optional controller-backed smoke test requires a running local DataHub
stack and source topics containing data:

```bash
CATCHALL_TEST_LOGIN_PASSWORD=change-me \
CATCHALL_TEST_TOPICS='enterprise/site/area/line/motor-1/equipment/main/current,enterprise/site/area/line/motor-1/equipment/main/voltage' \
pnpm run test:catchall:local
```

The standalone batch-history smoke starts the built API and a disposable local
Mosquitto broker, with synthetic loopback controller and QuestDB HTTP responses.
It requires `mosquitto` on PATH, or `MOSQUITTO_BIN` pointing at its executable:

```bash
pnpm run test:history-batch:local
# After building, also check cold multi-table reads without waiting slots:
node scripts/test-history-batch-local.mjs --cold-parallel-only
# Concurrent cold cache warming, 20 latest lookups, batch history and one Explore-style read:
node scripts/test-history-batch-local.mjs --cache-contention
```

This checks batch/single tuple and column equality, caller access, empty ranges,
row/scan limits, dependency failure, queue timeout, cancellation and recovery.
It is an HTTP/application regression test, not a test of a real QuestDB engine
or of migration between two deployed controllers. It creates only temporary
synthetic local configuration and credentials and removes its fixtures on exit.

The cache-seed handover smoke uses two actual API/SDK processes, loopback MQTT
and 2,000 synthetic registered topics. It holds initial reads during ownership
transfer and reverse transfer, checks that passive targets do not seed history,
waits for source exit0 and verifies a live cached value on both successors:

```bash
pnpm run test:cache-seed-handover:local
# With the same build, check default startup, MQTT and bounded recovery
node scripts/test-cache-seed-handover-local.mjs --on-demand
```

Controller and QuestDB HTTP replies are synthetic. This does not replace a
native two-controller migration test, real database commit verification or HA
acceptance. The test removes its local processes and temporary configuration.

The identity-writer rollback smoke needs only a disposable local QuestDB. It
writes one identity-enriched row, then emulates the previous Archiver writer by
writing a second row without optional identity columns. The current dual reader
must return both rows through their half-open binding intervals. The temporary
table is removed whether the smoke passes or fails.

```bash
QUESTDB_ROLLBACK_TEST_URL=http://localhost:9000 \
pnpm run test:identity-writer-rollback:local
```

Set `QUESTDB_ROLLBACK_TEST_USERNAME` and `QUESTDB_ROLLBACK_TEST_PASSWORD` when
the disposable QuestDB requires Basic authentication. This smoke is intentionally
not part of `pnpm run verify`, because it performs short-lived database writes.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance and
[SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## Releases

GitHub Releases are the deployment source of truth. A release tag such as
`4.1.0` or `v4.1.0` must match `package.json.version`. The tagged
`package.json` must also contain a compatible `unsDatahub` add-on manifest.
Tag pushes run an automated manifest/version check before normal verification.

## License

MIT © Aljoša Vister. See [LICENSE](LICENSE).

Data Catalog identity current-value cards also use `bindingConsistency: "current"`
on batch/last. It bypasses binding-plan cache and stale fallback and acknowledges
the same controller authority. Entity latest-value cache entries must be within
the original binding validity interval; the two-millisecond current-plan lookup
window is not the observation's validity window. A previous occupant's value
before a reused path's new binding is not reassigned to the new Asset. This does
not claim a fresh measurement: the response retains observation timestamp/age.


### Bounded cold-cache recovery (4.1.19)

Latest-value batch recovery rotates through cache misses within the existing
20-candidate per-request budget. Empty leading paths therefore do not repeatedly
exclude later archived values in a stable batch. Interleaved authorized request
lists have independent cursors, with a bounded 256-entry LRU of fingerprints;
no topic strings, caller identities, tokens or values are stored in that scheduler.
An evicted cursor restarts, so this is not a liveness guarantee under unbounded
request churn. Authorization, query throttling/coalescing, database concurrency,
row/range/response limits and raw tuple columns remain unchanged.

This also helps Controller 2.2.13 recover complete material operation declarations
from archive after startup. The API treats their scalar JSON as opaque data; it
does not approve relationships or infer missing outputs. Demo 6.1.23 requires the
Controller's manifest-aware reader even when the API is upgraded first. API
4.1.19 keeps its existing Controller compatibility range (>=2.1.145 <3).


### Bounded complete Raw exports

Since 4.1.20, the `exportWindow=half-open` option on GET `/api/catchall/<topic>`
uses `[from,to)` UTC point-time bounds. Supply explicit ISO `from`/`to`,
`dedupe=false` and a bounded `limit`. It cannot be combined with sampling,
summary or delta transformation. Fractional bounds retain their precision.
`stats.exportWindow=half-open` confirms this contract; `stats.truncated` uses
one-row SQL lookahead while returning at most the configured maxLimit. A
truncation reported by the upstream response also marks the window incomplete.
Existing access, range, scan, response size, timeout and query budgets apply.
Disconnecting the response cancels that export request's active read.

Clients can collect disjoint bounded windows and split incomplete windows,
retaining only complete pages. Preserve all equal-time observations; do not use
`last timestamp + 1ms` as a cursor. An unsplittable full timestamp group must
fail explicitly rather than download an incomplete result. These separate reads
are not a transactionally frozen database snapshot; keep historical data stable
during export. Existing non-export requests retain their inclusive time bounds.

### Fixed table previews

Use separate GET requests on the same authorized topic with `exportWindow=half-open`,
`from`, `to`, `dedupe=false`, `timeField=timestamp` and `limit=100`.
Use `stats.tableView.total` for the number of source rows. Each projection
uses the same bounds and table selection. Request a new window if the count,
schema or mapped tables change. These reads assume a stable historical window.
Up to 50,000 rows or the configured scan budget, whichever is smaller, are supported.

- `tableView=page&offset=0` returns raw rows newest first. Increase the offset
  by 100 for the next page. Equal timestamps remain separate.
- `tableView=lines&fields=["speed"]&pixels=1000&gapMs=1500` accepts up to six
  numeric columns per request. Encode the JSON array in the URL. Each row starts
  with first time, last time and number of records. Each requested field adds
  first value, minimum, time of minimum, maximum, time of maximum, last value and
  valid count. Times are microsecond offsets from `from` rounded down to a
  millisecond. Acquisition gaps split buckets. The API negotiates Brotli or
  gzip with the browser via `Accept-Encoding` for line responses. The same
  JSON and response size limit apply before compression. No custom decoder
  or additional query parameter is needed in Explore.
- `tableView=states` returns runs of equal values. `tableView=events` preserves
  discrete occurrences. Request one field at a time. Rows contain first and last
  ISO timestamps, label and count. When the lane exceeds `pixels` (2–1200),
  `stats.tableView.dense` is true and rows additionally contain the last label,
  number of transitions and non-null count. Zoom or read raw pages for detail.

Page through the table independently of the chart. For complete raw exports
use the original half-open window contract without `tableView`.

Deploy this API capability before a Controller that requires its completeness
proof for Raw Excel export. An older Controller remains compatible.

Version 4.1.20 uses UNS Kit 3.0.25. Controller 2.2.15 Raw Excel export requires
this API version or newer; deploy the API before using that export. The existing
Controller compatibility range remains unchanged for other consumers.

### Five-minute historian views

Sampled single-topic GETs support `envelope=true` to append numeric
`bucketMin` and `bucketMax` to each bucket alongside the selected aggregate.
The existing tuple and column metadata format also applies to the envelope.

An operator can provision a QuestDB materialized view for a numeric point table.
For a table with designated timestamp `time`, a full signal path in `topic`,
metric `numberValue`, and unit `uom`, use this definition:

```sql
CREATE MATERIALIZED VIEW readings_5m AS (
  SELECT time, topic, min(numberValue) lo, max(numberValue) hi,
         last(numberValue) v, last(uom) unit, last(time) observed,
         sum(cast(numberValue as double)) value_sum, count(numberValue) value_count
  FROM readings SAMPLE BY 5m
) PARTITION BY DAY;
```

Use the base table name plus `_5m` and its designated timestamp. Include every
present path column in this order: `topic, asset, objectType, objectId, attribute, fullTopic`.
Use the unit column selected by the API, omitting the unit projection when there
is none. The API checks this SELECT definition and the QuestDB catalog for each
eligible read. Avg divides the total sum by the total non-null count, including
raw edge measurements. For the older definition without sum and count, Avg reads
the base table. For aligned ranges, Last, Min, Max and Avg can combine complete
five-minute buckets with base rows at the inclusive upper edge. The API reports
the selected view in `stats.materializedView`. Incompatible queries, a missing
or lagging view, and tables with TTL use the existing base query. SQL deduplication,
interval overlap and capture sessions also use that path.

For compatible retained sources, the GET planner makes the same choice per
table. A single query merges interior view buckets and raw rows, retaining
event timestamps and the source-table tie-break for Last. All sources receive
the same measurement-time range, including late arrivals across a handover.
`stats.historyReads` reports the table, the view actually read (or null), and
a base-read reason. Count, Sum and requests with active row deduplication
keep their existing base-history semantics.

### History read replicas

Enable `catchAll.historyReader` on dedicated instances with unique UNS process names and handover disabled. Configure the matching controller name, version and instance ID under Controller's `unsApiGlobal.historyReaders`. Keep the same data sources and authorization settings on every reader. Sampled GET history and explicit JSON POST `/api/catchall/batch/range` requests can use these replicas. A selected reader handles the whole batch, checks access to every topic and runs the queries within its existing concurrency budget. The ordinary API still owns latest values, `/batch/last` and the mixed-mode `/batch` route. Upgrade all readers before enabling POST routing on the Controllers.

By default, each dedicated history reader can run six QuestDB queries at once.
The ordinary API defaults to four. An explicit `questdb.queryDiagnostics.maxConcurrent`
overrides the default. All requests in the process share the available slots.
A single batch can use up to the effective process limit or `maxQueued + 1`,
whichever is smaller, so concurrent lookups of the same schema can wait safely.

For two dedicated readers with a shared allocation of twelve queries, set the
following fields on **each** reader. Existing configurations with lower limits
keep those limits until you change them. Include any additional processes using
the same allocation in `maxInstances` and size the total for your database.

```json
{
  "questdb": {
    "queryDiagnostics": {
      "maxConcurrent": 6,
      "maxQueued": 8,
      "deploymentBudget": { "totalMaxConcurrent": 12, "maxInstances": 2 }
    }
  }
}
```

Built-in Triggers and Captures have been retired. Existing measurements can still be queried by topic and session ID. Before replacing an older runtime, finish active capture sessions and pending audit delivery on that runtime. Check that the older evaluator has stopped before enabling any replacement microservice.

## Reading cumulative meters in fixed intervals

Use `POST /api/catchall/batch/range` to read consumption instead of transferring
every counter sample to the client. The following request returns up to four
15-minute energy differences per topic, in the same unit as the register.

```json
{
  "topics": ["enterprise/site/area/line/meter/main/import", "enterprise/site/area/line/meter/main/export"],
  "from": "2026-01-01T10:00:00Z",
  "to": "2026-01-01T11:00:00Z",
  "timeField": "timestamp",
  "transform": "delta",
  "bucketMs": 900000,
  "counterMaxGapMs": 65000,
  "counterRollover": { "enterprise/site/area/line/meter/main/import": 100000000 }
}
```

- A positive integer `counterMaxGapMs` enables strict checks for sampled delta
  queries. By default (`counterGapCheck: "continuous"`), a gap **greater**
  than the limit invalidates every bucket it crosses,
  even when both bucket boundaries have readings. Missing buckets are omitted.
  Join series by timestamp and preserve missing values as unknown.
- For cumulative meters, set `counterGapCheck: "boundaries"` with
  `counterMaxGapMs: 150000` and `bucketMs: 900000` to check quarter-hour
  boundaries. Both GET and batch range support this setting. Each boundary
  requires an exact reading or two readings bracketing it at most 150 seconds
  apart in total. The API never extrapolates. A longer gap entirely inside
  the quarter is allowed. Observed resets still invalidate the affected
  delta. A reset that happens and recovers entirely between two observations
  cannot be detected. Use continuous checks when this risk is unacceptable.
  Verify `stats.sampling.counterLimits.gapCheck` is `"boundaries"` before
  relying on this mode with an older reader.
- Optional `counterRollover` is the exclusive modulus in register units. Pass a
  single positive number for all requested topics or a map of exact topic names
  in batch requests. On a single history GET use the numeric query parameter.
  Only declare a modulus for meters known to wrap. A drop from 99,999,995 to 69
  with modulus 100,000,000 contributes 74. A corrected step larger than 0.01%
  of the modulus or a decrease without a modulus breaks continuity. A reset
  close to wrap may still look like a wrap.
- The API unwraps before linear interpolation and labels complete buckets by
  their UTC start. Request through the end of the last desired bucket.
  Conflicting readings at the same time, changing units or readings outside
  the register range produce a topic error. Check each result for errors and
  `stats.sampling.counterLimits` before using the values.
- For strict timestamp deltas on DOUBLE, INT or SHORT counters, QuestDB
  returns one summary per nonempty bucket and unit, including boundary
  readings and continuity checks. Additional readings on either side of the
  range support interpolation. For a strict batch, up to eight authorized
  topics with the same single table, metric and unit column can share one
  SQL read. Windows, rollover, gap checks and the original reading count
  for `maxScanRows` remain per topic. Ambiguous legacy paths, deduplication
  and session filters keep separate reads. Other schemas use the original
  reading-by-reading calculation.
- Omit both fields for legacy behavior. Strict mode cannot be combined with
  `counterResetPolicy`. It applies to sampled history only, not latest values.

## Product traceability

Use `POST /api/catchall/batch/trace` on the main API with a bearer token.
Use the existing Lifecycle intervals to find when an object occupied a location.
Use this endpoint to follow confirmed production steps and material transformations.

```json
{
  "source": "plant-mes",
  "topics": [
    "enterprise/site/area/line/production/main/trace-step",
    "enterprise/site/area/cutter/production/main/trace-step"
  ],
  "productIds": ["0001"],
  "from": "2026-11-01T00:00:00Z",
  "to": "2026-11-08T00:00:00Z"
}
```

Supply 1–32 exact event topics and 1–128 string identifiers from one source.
Every topic requires history access under both the caller's rules and the
service configuration. The server resolves tables through its history mappings.
A forbidden topic rejects the entire request before any archive reads.

The response separates products by source, product type and string ID.
Pass `productType` to qualify all requested IDs. Without it, one ID may return
several entries in `products`. A missing type on a result or link means `product`.
Use the type from each link when navigating across types.
`timeline` preserves repeated visits in step order. `upstream` and `downstream`
list direct links with product ID, batch ID and asset reference. Request the
returned IDs to continue across more operations. The API reads QuestDB only
and includes the start but excludes the end.

For new providers, use the UNS Kit `prepareTraceEvent` helper to emit v1
`production.participation` events. Use one `trace-step` attribute per event
stream, with a dedicated table format. Each input and output has an explicit
role, a stable slot within an operation, and both confirmed counts. An assembly
with several inputs is one operation. Use the same topic, asset and occurrence
time for every slot of an operation. Give each visit its own operation ID.
The response retains the `batchId` field for the operation identifier.

To link a step to Explore, a provider can archive four additional string
columns on that same event revision. For example, use
`measurement_topic` = `enterprise/site/area/line/drive/main/speed`,
`measurement_from` = `2026-01-01T04:00:00Z`,
`measurement_to` = `2026-01-01T04:30:00Z` and
`measurement_quality` = `confirmed` or `estimated`. Supply the actual signal
window, up to 31 days, with explicit time zones. Confirmation times and
neighbouring visits do not define its bounds. A correction must carry its
own evidence. When the signal is readable and history is enabled, the step
can include `measurement: { topic, from, to, quality }`. Missing, conflicting
or invalid evidence leaves the step visible without a link. Opening the
link requires the usual independent authorization for signal history.

If current slots disagree on time or asset, or a visit shares an operation ID
with another physical step, the API keeps the steps visible, reports `review`
in `issues` and withholds links for that operation. Higher revisions that bring
the slots back into agreement restore the links. Planned slots never establish
physical links.

The reader checks revisions outside the selected window on the same authorized
topic, source and event format. It filters by distinct
operation IDs and also reads the operation ID and role to detect conflicting
steps across window boundaries. Product data from other windows stays out of
the response. The latest revision wins even when a correction moves a step to
a different week. The same event revision both inside and outside the window
returns HTTP 409. Changing an event key or moving to a different topic requires
explicit retraction by the publisher.

Revision checks apply the key filter first and share the request's query
limits. QuestDB may still scan old partitions when keys are unindexed.

Send `details: true` for one ID with a confirmed step in this window. Specify
its type when ambiguous. This separate request discovers authorized virtual
Tables by issuer and type, then reads the selected product from each provider.
An empty `sections` array means no matching visible sections. Details are current
and do not change the archived path.

Only production.participation events are accepted. Missing slots yield incomplete operations.
Conflicting counts require review. Input slots establish ancestry without adding a visit.
A plan or matching timestamp alone cannot establish a material link.

An empty result means no evidence in this scope. Include every relevant line
and the entire operation when checking a split. An entirely absent operation
cannot be detected from its events. Configured raw history window, row, scan and
response limits apply to the request. Narrow the scope on HTTP 413. No partial
graph is returned when an archive query fails.
