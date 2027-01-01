import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { encodeTableLines } from '../src/table-lines-encoding.js';

const json = JSON.stringify({
  data: Array.from({ length: 1000 }, (_, i) =>
    [i * 10000, i * 10000 + 9888, 3, null, -0.123456789012345, i * 10000 + 6, 1e-21, i * 10000 + 9888, 1e-21, 2]),
  stats: { tableView: { kind: 'lines', fields: ['moč'] } },
});

for (const [encoding, decompress] of [['br', brotliDecompressSync], ['gzip', gunzipSync]] as const) {
  test(encoding + ' preserves all JSON bytes, including fractional values and missing samples', async () => {
    const response = await encodeTableLines(json, encoding);
    assert.equal(response.encoding, encoding);
    assert.ok(Buffer.isBuffer(response.body));
    assert.ok(response.body.length < Buffer.byteLength(json));
    assert.equal(decompress(response.body).toString('utf8'), json);
  });
}

test('identity sends plain JSON without a Content-Encoding header', async () => {
  assert.deepEqual(await encodeTableLines(json, 'identity'), { body: json, encoding: undefined });
});
