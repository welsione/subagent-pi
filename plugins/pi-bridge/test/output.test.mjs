import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  capText,
  listArtifacts,
  normalizeOutputMode,
  pruneArtifacts,
  readArtifact,
  toolTarget,
  truncate,
  writeArtifact,
} from '../lib/output.mjs';

test('truncate：短文本原样返回，长文本保留头尾并标注', () => {
  assert.equal(truncate('short'), 'short');
  const long = 'a'.repeat(40_000);
  const out = truncate(long);
  assert.ok(out.length < long.length);
  assert.match(out, /已截断 \d+ 字符/);
  assert.ok(out.startsWith('a'.repeat(24_000)));
});

test('capText：硬上限截断并标记', () => {
  const { text, truncated } = capText('x'.repeat(20), 10);
  assert.equal(text.length, 10);
  assert.equal(truncated, true);
  assert.equal(capText('short', 10).truncated, false);
});

test('normalizeOutputMode：非法值回退默认', () => {
  assert.equal(normalizeOutputMode('artifact'), 'artifact');
  assert.equal(normalizeOutputMode('nope', 'summary'), 'summary');
  assert.equal(normalizeOutputMode(undefined), 'full');
});

test('pruneArtifacts：按数量保留最新 N 个', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-prune-'));
  try {
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      const path = join(dir, `pi-2026010100000${i}-aaaaaa.log`);
      writeFileSync(path, `content-${i}`);
      const t = (now - (5 - i) * 1000) / 1000;
      utimesSync(path, t, t); // i 越大越新
    }
    // 非本前缀的文件不受影响
    writeFileSync(join(dir, 'other.log'), 'keep me');

    const removed = pruneArtifacts(dir, { keep: 2, maxAgeMs: 0, now });
    assert.equal(removed, 3);
    const left = readdirSync(dir).filter((n) => n.startsWith('pi-')).sort();
    assert.deepEqual(left, ['pi-20260101000003-aaaaaa.log', 'pi-20260101000004-aaaaaa.log']);
    assert.ok(readdirSync(dir).includes('other.log'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneArtifacts：超过年龄的文件即使在新文件配额内也会删', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-prune-'));
  try {
    const now = Date.now();
    const old = join(dir, 'pi-20250101000000-oldold.log');
    writeFileSync(old, 'old');
    const oldTime = (now - 10 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(old, oldTime, oldTime);
    writeFileSync(join(dir, 'pi-20260101000000-newnew.log'), 'new');

    const removed = pruneArtifacts(dir, {
      keep: 10,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      now,
    });
    assert.equal(removed, 1);
    assert.deepEqual(readdirSync(dir), ['pi-20260101000000-newnew.log']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeArtifact：落盘后自动按 keep 清理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-prune-'));
  try {
    for (let i = 0; i < 3; i += 1) {
      writeArtifact(dir, `run-${i}`, { keep: 2, maxAgeMs: 0 });
      // 文件名字含秒级时间戳，强制错开 mtime 避免同秒排序不稳定
      const files = readdirSync(dir).filter((n) => n.startsWith('pi-'));
      files.forEach((name, index) => {
        const t = (Date.now() - (files.length - index) * 1000) / 1000;
        utimesSync(join(dir, name), t, t);
      });
    }
    const files = readdirSync(dir).filter((n) => n.startsWith('pi-'));
    assert.equal(files.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listArtifacts：按 mtime 倒序、限制数量、忽略非前缀文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-list-'));
  try {
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) {
      const path = join(dir, `pi-2026010100000${i}-aaaaaa.log`);
      writeFileSync(path, `body-${i}`);
      const t = (now - (3 - i) * 1000) / 1000;
      utimesSync(path, t, t);
    }
    writeFileSync(join(dir, 'other.log'), 'ignore');

    const all = listArtifacts(dir);
    assert.equal(all.length, 3);
    assert.deepEqual(
      all.map((file) => file.name),
      [
        'pi-20260101000002-aaaaaa.log',
        'pi-20260101000001-aaaaaa.log',
        'pi-20260101000000-aaaaaa.log',
      ],
    );
    assert.equal(all[0].size, Buffer.byteLength('body-2'));
    assert.ok(all[0].mtimeMs > 0);

    const limited = listArtifacts(dir, { limit: 2 });
    assert.equal(limited.length, 2);

    assert.deepEqual(listArtifacts(join(dir, 'missing-dir')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeArtifact / readArtifact：落盘、分页、越界', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-out-'));
  try {
    const content = '0123456789'.repeat(10);
    const { path } = writeArtifact(dir, content);
    assert.ok(path);

    const page = readArtifact({ dir, path, offset: 5, limit: 10 });
    assert.equal(page.total, content.length);
    assert.equal(page.offset, 5);
    assert.equal(page.slice, content.slice(5, 15));

    const beyond = readArtifact({ dir, path, offset: 10_000, limit: 10 });
    assert.equal(beyond.slice, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readArtifact：拒绝目录外文件与符号链接逃逸', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-out-'));
  try {
    assert.throws(() => readArtifact({ dir, path: '/etc/passwd' }), /只允许读取/);

    const outside = mkdtempSync(join(tmpdir(), 'pibr-outside-'));
    const secret = join(outside, 'secret.log');
    writeFileSync(secret, 'top secret');
    const link = join(dir, 'link.log');
    symlinkSync(secret, link);
    try {
      assert.throws(() => readArtifact({ dir, path: link }), /只允许读取/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readArtifact：path 必填、文件不存在有明确错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-out-'));
  try {
    assert.throws(() => readArtifact({ dir, path: '' }), /path 必填/);
    assert.throws(() => readArtifact({ dir, path: join(dir, 'missing.log') }), /文件不存在/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('toolTarget：优先命令/路径，其次 JSON 预览', () => {
  assert.equal(toolTarget({ command: 'ls  -la' }), 'ls -la');
  assert.equal(toolTarget({ file_path: '/tmp/a.ts' }), '/tmp/a.ts');
  assert.equal(toolTarget({ foo: 'bar' }), '{"foo":"bar"}');
  assert.equal(toolTarget(null), '');
});
