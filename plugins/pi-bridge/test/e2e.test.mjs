/**
 * 端到端测试：真实 pi + 真实本地模型（splash/qwen4）。
 * 需要 `PI_BRIDGE_E2E=1` 才运行，避免普通 `node --test` 依赖模型服务。
 *
 * 运行：npm run test:e2e
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { McpClient } from './helpers/mcp-client.mjs';

const PI_BIN = process.env.PI_BIN || '/opt/homebrew/bin/pi';
const enabled = process.env.PI_BRIDGE_E2E === '1' && existsSync(PI_BIN);
const skip = enabled ? false : '设置 PI_BRIDGE_E2E=1 且本机存在 pi 后运行';

function clientAt(dir, env = {}) {
  return new McpClient({
    cwd: dir,
    env: {
      PI_BIN,
      PI_BRIDGE_ARTIFACT_DIR: join(dir, 'artifacts'),
      ...env,
    },
  });
}

function makeClient(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-e2e-'));
  return {
    client: clientAt(dir, env),
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeClientAt(dir, env = {}) {
  return { client: clientAt(dir, env), dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const meta = (sessionId) => ({ session_id: sessionId, workspace_path: undefined });

test('真实 pi：简单委托返回 exit=0 与文本', { skip }, async () => {
  const { client, dir, cleanup } = makeClient();
  try {
    await client.initialize();
    const res = await client.tool(
      'pi_delegate',
      {
        task: '只回复 e2e-ok 这一个词，不要解释，不要用工具。',
        cwd: dir,
        approve: true,
        thinking: 'off',
        session: 'none',
        timeout_s: 120,
      },
      meta('e2e-1'),
    );
    const text = res.content[0].text;
    assert.equal(res.isError, undefined, text);
    assert.match(text, /^\[pi] exit=0 mode=rpc/);
    assert.match(text, /e2e-ok/i);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('真实 pi：同一 ZCode 会话续接上下文', { skip }, async () => {
  const { client, dir, cleanup } = makeClient();
  try {
    await client.initialize();
    const first = await client.tool(
      'pi_delegate',
      { task: '记住暗号：海豚-77。只回复"记住"。', cwd: dir, approve: true, thinking: 'off', timeout_s: 120 },
      meta('e2e-2'),
    );
    assert.equal(first.isError, undefined, first.content[0].text);

    const status = await client.tool('pi_status', { cwd: dir }, meta('e2e-2'));
    assert.match(status.content[0].text, /^\[pi-status] running/);

    const second = await client.tool(
      'pi_delegate',
      { task: '刚才的暗号是什么？只输出暗号本身。', cwd: dir, approve: true, thinking: 'off', timeout_s: 120 },
      meta('e2e-2'),
    );
    assert.equal(second.isError, undefined, second.content[0].text);
    assert.match(second.content[0].text, /海豚-77/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('真实 pi：abort 中止运行中的任务，status 可见流式状态', { skip }, async () => {
  const { client, dir, cleanup } = makeClient();
  try {
    await client.initialize();
    const running = client.tool(
      'pi_delegate',
      { task: '用 bash 运行 `sleep 40`，完成后回复 done。', cwd: dir, approve: true, thinking: 'off', timeout_s: 120 },
      meta('e2e-3'),
    );
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const status = await client.tool('pi_status', { cwd: dir }, meta('e2e-3'));
    assert.match(status.content[0].text, /streaming: true/);
    const abort = await client.tool('pi_abort', { cwd: dir }, meta('e2e-3'));
    assert.match(abort.content[0].text, /abort/);
    const result = await running;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /ABORTED|aborted/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('真实 pi：MCP 服务重启后仍能续接同一 pi 会话', { skip }, async () => {
  const first = makeClient();
  try {
    await first.client.initialize();
    const res = await first.client.tool(
      'pi_delegate',
      { task: '记住暗号：珊瑚-88。只回复"记住"。', cwd: first.dir, approve: true, thinking: 'off', timeout_s: 120 },
      meta('e2e-resume'),
    );
    assert.equal(res.isError, undefined, res.content[0].text);
  } finally {
    await first.client.stop();
  }

  const second = makeClientAt(first.dir);
  try {
    await second.client.initialize();
    const res = await second.client.tool(
      'pi_delegate',
      { task: '刚才的暗号是什么？只输出暗号本身。', cwd: first.dir, approve: true, thinking: 'off', timeout_s: 120 },
      meta('e2e-resume'),
    );
    assert.equal(res.isError, undefined, res.content[0].text);
    assert.match(res.content[0].text, /珊瑚-88/);
  } finally {
    await second.client.stop();
    first.cleanup();
  }
});

test('真实 pi：artifact 模式落盘并可分页读取', { skip }, async () => {
  const { client, dir, cleanup } = makeClient();
  try {
    await client.initialize();
    const res = await client.tool(
      'pi_delegate',
      {
        task: '依次输出三行：one / two / three。不要解释。',
        cwd: dir,
        approve: true,
        thinking: 'off',
        session: 'none',
        timeout_s: 120,
        output_mode: 'artifact',
      },
      meta('e2e-4'),
    );
    const text = res.content[0].text;
    const match = text.match(/artifact: (\S+)/);
    assert.ok(match, text);
    const read = await client.tool('pi_read_artifact', { path: match[1], offset: 0, limit: 200 });
    assert.match(read.content[0].text, /total=\d+/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('真实 pi：PI_BRIDGE_RPC=0 的一次性模式', { skip }, async () => {
  const { client, dir, cleanup } = makeClient({ PI_BRIDGE_RPC: '0' });
  try {
    await client.initialize();
    const res = await client.tool(
      'pi_delegate',
      { task: '只回复 oneshot-e2e 这一个词。', cwd: dir, approve: true, thinking: 'off', timeout_s: 120 },
      meta('e2e-5'),
    );
    const text = res.content[0].text;
    assert.equal(res.isError, undefined, text);
    assert.match(text, /mode=oneshot/);
    assert.match(text, /oneshot-e2e/i);
  } finally {
    await client.stop();
    cleanup();
  }
});
