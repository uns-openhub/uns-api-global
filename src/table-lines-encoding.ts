import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const compressBr = promisify(brotliCompress);
const compressGzip = promisify(gzip);

// Use the asynchronous codecs. A single chart can request several batches
// of numeric columns concurrently on the same reader.
export async function encodeTableLines(json: string, encoding: string) {
  if (encoding === 'br') {
    const body = await compressBr(json, { params: { [constants.BROTLI_PARAM_QUALITY]: 3 } });
    return { body, encoding };
  }
  if (encoding === 'gzip') {
    return { body: await compressGzip(json, { level: 4 }), encoding };
  }
  return { body: json, encoding: undefined };
}
