import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readServerLines } from '../modules/server.js';

test('App Server preserves Unicode separators and split UTF-8 bytes within JSON records', () => {
  const stream = new PassThrough();
  const records = [];
  readServerLines(stream, line => records.push(JSON.parse(line)));
  const first = { id: 1, result: 'Łódź\u2028one\u2029two\u2029🙂\nthree' };
  const bytes = Buffer.from(JSON.stringify(first) + '\r');
  for (const byte of bytes) stream.write(Buffer.from([byte]));
  assert.deepEqual(records, []);
  stream.end('\n{"id":2}\n{"id":3}\n');
  assert.deepEqual(records, [first, { id: 2 }, { id: 3 }]);
});
