import test from 'node:test';
import assert from 'node:assert/strict';

import { FramingError, LineSplitter, encodeRecord, parseRecord } from '../lib/protocol.mjs';

test('按 LF 切分，保留空行与行内特殊字符', () => {
  const splitter = new LineSplitter();
  assert.deepEqual(splitter.push('{"a":1}\n{"b":2}\n'), ['{"a":1}', '{"b":2}']);
  assert.deepEqual(splitter.push('{"c":3}'), []);
  assert.deepEqual(splitter.push('\n'), ['{"c":3}']);
});

test('CRLF 只剥掉行尾一个 \\r', () => {
  const splitter = new LineSplitter();
  assert.deepEqual(splitter.push('{"a":1}\r\n\r\n'), ['{"a":1}', '']);
});

test('U+2028 / U+2029 不是记录边界（readline 会在这里出错）', () => {
  const splitter = new LineSplitter();
  const payload = '{"text":"a\u2028b\u2029c"}';
  assert.deepEqual(splitter.push(`${payload}\n`), [payload]);
  assert.equal(JSON.parse(payload).text, 'a\u2028b\u2029c');
});

test('跨 chunk 的 UTF-8 多字节字符不会被切碎', () => {
  const bytes = Buffer.from('{"t":"中文🙂"}\n', 'utf8');
  const splitPoints = [1, 4, 9, bytes.length - 3];
  const splitter = new LineSplitter();
  const lines = [];
  let offset = 0;
  for (const point of splitPoints) {
    lines.push(...splitter.push(bytes.subarray(offset, point)));
    offset = point;
  }
  lines.push(...splitter.push(bytes.subarray(offset)));
  assert.deepEqual(lines, ['{"t":"中文🙂"}']);
  assert.equal(JSON.parse(lines[0]).t, '中文🙂');
});

test('没有换行的超长记录抛 FramingError 并清空缓冲', () => {
  const splitter = new LineSplitter({ maxLineBytes: 10 });
  assert.throws(() => splitter.push('x'.repeat(11)), FramingError);
  assert.deepEqual(splitter.push('{"ok":1}\n'), ['{"ok":1}']);
});

test('flush 取出残留半行', () => {
  const splitter = new LineSplitter();
  assert.deepEqual(splitter.push('{"partial":true}'), []);
  assert.deepEqual(splitter.flush(), ['{"partial":true}']);
  assert.deepEqual(splitter.flush(), []);
});

test('encodeRecord 永远以单个 LF 结尾', () => {
  assert.equal(encodeRecord({ id: 1, type: 'get_state' }), '{"id":1,"type":"get_state"}\n');
});

test('parseRecord 坏行交给 onError，不影响后续', () => {
  const errors = [];
  assert.equal(parseRecord('not json', (e, raw) => errors.push(raw)), null);
  assert.deepEqual(errors, ['not json']);
  assert.deepEqual(parseRecord('{"ok":true}'), { ok: true });
  assert.equal(parseRecord('   '), null);
});
