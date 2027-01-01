import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readTableView as readJson } from '../src/table-view.js';

async function readTableView(request: Parameters<typeof readJson>[0]) {
  return JSON.parse(await readJson(request));
}

const from = '2026-01-01T00:00:00.000123Z',
  to = '2026-01-01T00:01:00.000123Z';
const cols = ['timestamp', 'fullTopic', 'rpm', 'phase', 'enabled'];
const req = {
  source: 'samples',
  schema: {
    orderedColumns: cols,
    columns: new Set(cols),
    columnTypes: new Map(cols.map((n, i) => [n, ['TIMESTAMP', 'SYMBOL', 'DOUBLE', 'STRING', 'BOOLEAN'][i]!])),
  },
  parsed: { fullPath: 'enterprise/site/area/line/reading' },
  range: { from, to, toExclusive: true },
  limit: 100,
  maxScanRows: 200000,
  maxResponseBytes: 1048576,
  history: { tables: ['samples'] },
};
const output = (data: unknown[][]) => ({
  data,
  raw: { columns: [...cols, '__viewTotal'].map((name) => ({ name })) },
});

test('page retains equal timestamps, hides the count and applies the same authorized topic and exact bounds', async () => {
  const result = await readTableView({
    ...req,
    query: { tableView: 'page', offset: '100' },
    read: async (sql) => {
      assert.ok(sql.includes("'enterprise/site/area/line/reading'"));
      assert.ok(sql.includes(">= '" + from + "'") && sql.includes("< '" + to + "'"));
      assert.match(sql, /order by "timestamp" DESC,.*"rpm" DESC.*limit 100,200/is);
      return output([
        [from, 'enterprise/site/area/line/reading', 10, 'A', true, 102],
        [from, 'enterprise/site/area/line/reading', 10, 'A', true, 102],
      ]);
    },
  });
  assert.equal(result.stats.tableView.total, 102);
  assert.equal(result.data.length, 2);
  assert.equal(result.stats.raw.columns.length, 5);
  assert.deepEqual(result.data[0], result.data[1]);
  assert.equal(result.data[0]?.length, 5);
});

test('lines retain temporal placement of extrema and split on acquisition gaps', async () => {
  const later = '2026-01-01T00:00:00.010456Z';
  const result = await readTableView({
    ...req,
    query: { tableView: 'lines', fields: '["rpm"]', gapMs: '1500' },
    read: async (sql) => {
      assert.match(sql, /arg_min\(ts,v0\).*arg_max\(ts,v0\)/);
      assert.match(sql, /1500000/);
      assert.match(sql, /group by .*segment/);
      return output([[from, later, 2, 9, 2, later, 9, from, 2, 2]]);
    },
  });
  assert.deepEqual(result.data, [[123, 10456, 2, 9, 2, 10456, 9, 123, 2, 2]]);
});

test('state runs and repeated discrete events are separate; dense summaries preserve return transitions', async () => {
  for (const kind of ['states', 'events']) {
    let calls = 0;
    const result = await readTableView({
      ...req,
      query: { tableView: kind, fields: '["phase"]', pixels: 2 },
      read: async (sql) => {
        if (!calls++) {
          assert.equal(sql.includes('group by runId'), kind === 'states');
          return output([
            [from, from, 'A', 1],
            [from, from, 'B', 1],
            [from, from, 'A', 1],
          ]);
        }
        assert.match(sql, /sum\(changed\)/);
        assert.match(sql, /dense_rank\(\) over \(order by val\)/);
        return output([[from, from, 'A', 3, 'A', 2, 3]]);
      },
    });
    assert.equal(result.stats.tableView.dense, true);
    assert.equal(result.stats.tableView.total, 3);
    assert.equal(result.data[0]?.[5], 2);
  }
});

test('reject invalid fields, modes and bounds before reading', async () => {
  let reads = 0;
  for (const query of [
    { tableView: 'lines', fields: '["rpm,other"]' },
    { tableView: 'lines', fields: '["phase"]' },
    { tableView: 'states', fields: '["phase","rpm"]' },
    { tableView: 'page', offset: -1 },
    { tableView: 'states', fields: '[]' },
    { tableView: 'lines', fields: '["rpm"]', pixels: 200000 },
    { tableView: 'other' },
    { tableView: 'events', fields: '["enabled"]', gapMs: '1;select' },
  ])
    await assert.rejects(
      readTableView({
        ...req,
        query,
        read: async () => {
          reads++;
          return output([]);
        },
      }),
      { status: 400 },
    );
  assert.equal(reads, 0);
});
test('enforce window, scan, and response budgets', async () => {
  const opts = {
    ...req,
    query: { tableView: 'page' },
    read: async () => output([[from, 'topic', 1, 'A', false, 2]]),
  };
  await assert.rejects(readTableView({ ...opts, range: null }), { status: 400 });
  await assert.rejects(readTableView({ ...opts, maxScanRows: 1 }), { status: 413 });
  await assert.rejects(readTableView(opts), { status: 502 });  await assert.rejects(readTableView({ ...opts, limit: 1, maxResponseBytes: 20 }), { status: 413 });
});

test('compressible line batches must still fit the uncompressed byte budget', async () => {
  const rows = Array.from({ length: 100 }, () => [from, from, 1, 0, 0, from, 0, from, 0, 1]);
  await assert.rejects(readJson({
    ...req,
    query: { tableView: 'lines', fields: '["rpm"]' },
    maxResponseBytes: 1024,
    read: async () => output(rows),
  }), { status: 413 });
});
