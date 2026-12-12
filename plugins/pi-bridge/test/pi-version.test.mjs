import test from 'node:test';
import assert from 'node:assert/strict';

import { detectPiVersion, parseVersion, versionWarning } from '../lib/pi-version.mjs';

test('parseVersion：常见输出格式', () => {
  assert.deepEqual(parseVersion('1.8.0'), { raw: '1.8.0', major: 1, minor: 8, patch: 0 });
  assert.equal(parseVersion('pi 1.8.0\n').raw, '1.8.0');
  assert.equal(parseVersion('v2.0.1-beta').major, 2);
  assert.equal(parseVersion('no version here'), null);
});

test('detectPiVersion：真实可执行文件与不存在路径', () => {
  const ok = detectPiVersion({ bin: process.execPath, timeoutMs: 5000 });
  assert.match(ok.version, /^\d+\.\d+\.\d+$/);

  const bad = detectPiVersion({ bin: '/nonexistent/pi-binary' });
  assert.equal(bad.version, null);
  assert.ok(bad.error);
});

test('versionWarning：命中任一测试基线不告警，偏离才告警', () => {
  assert.equal(versionWarning({ version: '1.8.3', major: 1, minor: 8 }), null);
  assert.equal(versionWarning({ version: '1.10.0', major: 1, minor: 10 }), null);
  assert.match(versionWarning({ version: '2.0.0', major: 2, minor: 0 }), /测试过的 1\.8 \/ 1\.10\.x/);
  assert.match(versionWarning(null), /无法探测/);
  // 自定义基线（单值字符串）仍兼容
  assert.equal(versionWarning({ version: '1.9.1', major: 1, minor: 9 }, '1.9'), null);
});
