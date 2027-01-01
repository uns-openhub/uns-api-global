import {
  HttpError,
  extractScanRowCount,
  buildSourceSql,
  deriveBucketMs,
  quoteIdentifier,
  resolveTemporalStrategy,
  type ParsedPath,
  type QuestDbHistoryResponse,
  type TableSchema,
  type TimeRange,
} from './catchall-helpers.js';
import type { HistoryTableSource } from './history-table-source.js';

export const tableViewParams: { name: string; type: 'string' | 'number'; description: string }[] = [
  {
    name: 'tableView',
    type: 'string',
    description:
      'Fixed half-open table window. page returns raw rows, lines returns first/min/max/last with sample times, states returns repeated runs, events counts discrete occurrences. Dense lanes include boundary values and changes.',
  },
  { name: 'offset', type: 'number', description: 'Zero-based newest-first page offset. Use limit up to 100.' },
  {
    name: 'fields',
    type: 'string',
    description: 'JSON array of up to six numeric fields for lines or one field per lane.',
  },
  { name: 'pixels', type: 'number', description: 'Horizontal chart resolution, 2–1200.' },
  {
    name: 'gapMs',
    type: 'number',
    description: 'Break continuity after this many milliseconds. Zero disables gap detection.',
  },
];

/** Keep paged and complete raw table column order identical. */
export function buildDataColumnList(columns: Set<string>): string[] {
  const preferredOrder = [
    'topic',
    'attribute',
    'asset',
    'objectType',
    'objectId',
    'valueType',
    'value',
    'numberValue',
    'stringValue',
    'uom',
    'intervalStart',
    'intervalEnd',
    'time',
    'timestamp',
    'interval',
  ];
  const knownSet = new Set(preferredOrder);
  const selected = preferredOrder.filter((column) => columns.has(column));
  // Append any custom/dynamic columns not in the known list (e.g. batchId,
  // materialId, recipeId, event, quantity — from table-type attributes).
  const custom = Array.from(columns)
    .filter((col) => !knownSet.has(col))
    .sort();
  const result = [...selected, ...custom];
  if (result.length) return result;
  return ['timestamp'];
}

type Request = {
  source: HistoryTableSource;
  schema: TableSchema;
  parsed: ParsedPath;
  range: TimeRange | null;
  query: Record<string, unknown>;
  limit: number;
  maxScanRows: number;
  maxResponseBytes: number;
  history: unknown;
  read: (sql: string) => Promise<QuestDbHistoryResponse>;
};

function integer(value: unknown, min: number, max: number) {
  if (!/^\d+$/.test(String(value)) || Array.isArray(value) || Number(value) < min || Number(value) > max)
    throw new HttpError(400, 'Invalid table view bounds.');
  return Number(value);
}

function projection(value: unknown, schema: TableSchema, lines: boolean): string[] {
  let fields: unknown;
  try {
    fields = JSON.parse(String(value));
  } catch {
    fields = null;
  }
  if (
    !Array.isArray(fields) ||
    !fields.length ||
    fields.length > (lines ? 6 : 1) ||
    new Set(fields).size !== fields.length ||
    fields.some((field) => {
      if (typeof field !== 'string' || !schema.columns.has(field)) return true;
      const type = schema.columnTypes.get(field) ?? '';
      return (
        !['BYTE', 'SHORT', 'INT', 'LONG', 'FLOAT', 'DOUBLE'].includes(type) &&
        (lines || !['STRING', 'VARCHAR', 'SYMBOL', 'BOOLEAN'].includes(type))
      );
    })
  )
    throw new HttpError(400, 'Invalid table view fields.');
  return fields;
}

// Only the innermost relation reads physical tables. Its topic, session, retained
// history and precise time filters are identical to the raw export path.
export async function readTableView(req: Request) {
  const { query, schema, range, limit } = req;
  const kind = query['tableView'];
  if (
    !range?.toExclusive ||
    !range.from ||
    !range.to ||
    (kind !== 'page' && kind !== 'lines' && kind !== 'states' && kind !== 'events')
  )
    throw new HttpError(400, 'Use a half-open raw window for table views.');
  const temporal = resolveTemporalStrategy(schema, 'timestamp');
  const time = quoteIdentifier(temporal.fromColumn);
  const fields =
    kind === 'page' ? buildDataColumnList(schema.columns) : projection(query['fields'], schema, kind === 'lines');
  // One extra row makes over-budget windows fail as a whole, before an
  // unbounded sort/window function could run over the entire history.
  const maxRows = Math.min(50000, req.maxScanRows);
  const src =
    buildSourceSql(req.source, req.parsed, range, false, schema, temporal, fields) + ' LIMIT ' + (maxRows + 1);
  const offset = integer(query['offset'] ?? 0, 0, req.maxScanRows);
  const pixels = integer(query['pixels'] ?? 1000, 2, 1200);
  const gap = integer(query['gapMs'] ?? 0, 0, 2147483647);
  const bucketMs = kind === 'page' ? 0 : deriveBucketMs(range, pixels);
  const floor = `timestamp_floor('${bucketMs}T',ts)`;
  const tooLarge = () => new HttpError(413, 'Table view exceeds the configured budget. Narrow the window.');
  const run = async (sql: string) => {
    const result = await req.read(sql);
    if ((extractScanRowCount(result.raw) ?? 0) > req.maxScanRows) throw tooLarge();
    if (!result.data.every(Array.isArray)) throw new HttpError(502, 'Invalid table result.');
    return { rows: result.data as unknown[][], columns: result.raw['columns'] as unknown[] };
  };
  let columns: unknown[] = [];
  let data: unknown[][];
  let total = 0;
  let dense = false;
  if (kind === 'page') {
    if (limit > 100 || offset >= maxRows) throw new HttpError(400, 'Invalid table page.');
    // Deterministic ties, including page boundaries. Identical rows remain distinct.
    const order = [
      temporal.orderBy,
      ...fields.filter((f) => f !== temporal.fromColumn).map((f) => quoteIdentifier(f) + ' DESC'),
    ].join(', ');
    const result = await run(`select *, count() over () as __viewTotal from (${src})
      order by ${order} limit ${offset},${offset + limit}`);
    if (!Array.isArray(result.columns) || result.columns.length !== fields.length + 1)
      throw new HttpError(502, 'Invalid table columns.');
    columns = result.columns.slice(0, -1);
    total = Number(result.rows[0]?.at(-1) ?? 0);
    data = result.rows.map((row) => row.slice(0, -1));
    if (offset && !data.length) throw new HttpError(409, 'Table changed. Reload the window.');
  } else if (kind === 'lines') {
    // Split a bucket at actual acquisition gaps before selecting extrema. A
    // displayed point must always carry its own time, never the bucket start.
    const inputs = fields.map((f, i) => `${quoteIdentifier(f)} as v${i}`);
    let series = `select ${time} as ts, ${inputs.join(',')} from (${src})`;
    if (gap) {
      const prev = `select *, lag(ts) over (order by ts) as prevTime from (${series})`;
      series = `select *, sum(case when datediff('u',prevTime,ts)>${gap * 1000} then 1 else 0 end)
        over (order by ts rows between unbounded preceding and current row) as segment from (${prev})`;
    }
    const measures = fields.map(
      (_, i) => `first(v${i}),min(v${i}),arg_min(ts,v${i}),max(v${i}),arg_max(ts,v${i}),last(v${i}),count(v${i})`,
    );
    const result = await run(`select first(ts),last(ts),count(),${measures.join(',')}
      from (${series} order by ts) group by ${floor}${gap ? ',segment' : ''} order by 1 limit ${pixels * 2 + 1}`);
    if (result.rows.length > pixels * 2) throw tooLarge();
    // Delta-encode sample times in microseconds relative to the window's
    // first millisecond. Raw page times are never rounded.
    const origin = Date.parse(range.from);
    const micros = (ts: unknown) => {
      if (ts == null) return null;
      const iso = String(ts);
      const us =
        (Date.parse(iso) - origin) * 1000 +
        Number((iso.split('.')[1] ?? '').replace('Z', '').padEnd(6, '0').slice(3, 6));
      if (!Number.isSafeInteger(us)) throw new HttpError(502, 'Invalid sample time.');
      return us;
    };
    data = result.rows.map((row) => {
      const out = [micros(row[0]), micros(row[1]), row[2]];
      for (let j = 3; j < row.length; j += 7) {
        out.push(row[j], row[j + 1], micros(row[j + 2]), row[j + 3], micros(row[j + 4]), row[j + 5], row[j + 6]);
      }
      return out;
    });
    total = data.reduce((s, row) => s + Number(row[2]), 0);
  } else {
    // QuestDB has no BOOLEAN lag and some versions lose the symbol
    // dictionary in nested windows. Compare their actual labels instead.
    const name = fields[0]!;
    const value = ['SYMBOL', 'BOOLEAN'].includes(schema.columnTypes.get(name) ?? '')
      ? `cast(${quoteIdentifier(name)} as string)`
      : quoteIdentifier(name);
    const lane = `select ${time} as ts, ${value} as val from (${src})`;
    // lag(text) can silently coerce numeric-looking identifiers to DOUBLE.
    // Rank labels by equality so e.g. '01' and '1' are distinct.
    const ranked = `select ts,val,dense_rank() over (order by val) as category from (${lane})`;
    const prev = `select ts,val,category,lag(category) over (order by ts,val) as priorValue,
      lag(ts) over (order by ts,val) as prevTime from (${ranked})`;
    const mark = `select ts,val, case when prevTime is null then 0
      when category!=priorValue then 1 else 0 end as changed,
      ${gap ? `case when datediff('u',prevTime,ts)>${gap * 1000} then 1 else 0 end` : '0'} as missed from (${prev})`;
    const runs = `select ts,val,sum(changed+missed) over
      (order by ts,val rows between unbounded preceding and current row) as runId from (${mark})`;
    // Keep exact state runs. An event is an occurrence even if the label
    // repeats. Dense markers include transitions across bucket boundaries.
    data =
      kind === 'states'
        ? (
            await run(`select min(ts),max(ts),val,count() from (${runs})
      group by runId,val order by runId limit ${pixels + 1}`)
          ).rows
        : (await run(`select ts,ts,val,1 from (${lane}) order by ts,val limit ${pixels + 1}`)).rows;
    if (data.length > pixels) {
      dense = true;
      data = (
        await run(`select first(ts),last(ts),first(val),count(),last(val),sum(changed),count(val)
        from (${mark} order by ts,val) group by ${floor} order by 1 limit ${pixels + 1}`)
      ).rows;
      if (data.length > pixels) throw tooLarge();
    }
    total = data.reduce((s, row) => s + Number(row[3]), 0);
  }
  if (!Number.isSafeInteger(total) || total < 0 || total > maxRows) throw tooLarge();
  if (kind === 'page' && data.length !== Math.min(limit, total - offset))
    throw new HttpError(502, 'Incomplete table page.');
  const stats = {
    tableView: { kind, total, offset, fields, dense, bucketMs, gapMs: gap },
    history: req.history,
    from: range.from,
    to: range.to,
    exportWindow: 'half-open',
    timeFieldResolved: 'timestamp',
    timeFromColumn: temporal.fromColumn,
    rowCount: data.length,
    limit,
    truncated: false,
    raw: { columns },
  };
  // Budget the full response before negotiating transport compression.
  const json = JSON.stringify({ data, stats });
  if (Buffer.byteLength(json) > req.maxResponseBytes) throw tooLarge();
  return json;
}
