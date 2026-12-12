import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyModel,
  buildOneShotArgs,
  pickModel,
  resolveLegacySessionMode,
  runLegacy,
} from '../lib/delegate.mjs';
import { createTracker } from '../lib/tracker.mjs';
import { formatStats } from '../lib/format.mjs';
import { RpcProcess } from '../lib/rpc-client.mjs';

const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));

test('createTracker：文本、工具、provider 错误、abort 都能识别', () => {
  const tracker = createTracker();

  tracker.consume({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'hello' },
  });
  assert.equal(tracker.state.textChars, 5);

  tracker.consume({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } });
  tracker.consume({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', isError: false, durationMs: 7 });
  assert.equal(tracker.toolSummary(), 'bash×1');
  assert.equal(tracker.toolEntries()[0].target, 'ls');

  tracker.consume({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'error', errorMessage: '529' },
  });
  assert.equal(tracker.state.providerError, '529');
  assert.equal(tracker.lastAssistantText(), 'done');

  tracker.consume({ type: 'agent_settled', aborted: true });
  assert.equal(tracker.state.settled, true);
  assert.equal(tracker.state.aborted, true);
});

test('createTracker：工具失败会计数并在 activity 中标出', () => {
  const tracker = createTracker();
  tracker.consume({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'false' } });
  tracker.consume({
    type: 'tool_execution_end',
    toolCallId: 'c1',
    toolName: 'bash',
    isError: true,
    durationMs: 2,
    result: { content: [{ type: 'text', text: 'exit 1' }] },
  });
  assert.equal(tracker.state.toolErrors, 1);
  assert.equal(tracker.toolEntries()[0].status, 'error');
});

test('pickModel：精确 id、provider/id、唯一模糊、歧义回退 null', () => {
  const models = [
    { id: 'splash/qwen4', provider: 'magpie' },
    { id: 'splash/qwen4-1m', provider: 'magpie' },
    { id: 'other/model', provider: 'other' },
  ];
  assert.equal(pickModel(models, 'splash/qwen4').id, 'splash/qwen4');
  assert.equal(pickModel(models, 'magpie/splash/qwen4').id, 'splash/qwen4');
  assert.equal(pickModel(models, 'other/model').id, 'other/model');
  assert.equal(pickModel(models, 'qwen4-1m').id, 'splash/qwen4-1m');
  assert.equal(pickModel(models, 'model').id, 'other/model');
  assert.equal(pickModel(models, 'qwen4'), null); // 歧义：两个 splash 模型都命中
  assert.equal(pickModel(models, 'nope'), null);
});

test('applyModel：走 set_model 并返回命中的模型；未知模型列出可用项', async () => {
  const rpc = new RpcProcess({
    bin: FAKE_PI,
    args: ['--mode', 'rpc', '--no-session'],
    cwd: '/tmp',
    env: process.env,
    log: () => {},
  });
  await rpc.start();
  try {
    const model = await applyModel(rpc, 'fake/model');
    assert.equal(model.id, 'fake/model');
    await assert.rejects(applyModel(rpc, 'nope/nope'), /未知模型 .*可用：fake\/model, other\/model/);
  } finally {
    await rpc.close({ graceMs: 500 });
  }
});

test('buildOneShotArgs：none / continue / 显式 id', () => {
  assert.deepEqual(buildOneShotArgs({ task: 'x', session: 'none' }), ['-p', '--no-session', '--', 'x']);
  assert.deepEqual(buildOneShotArgs({ task: 'x', session: 'continue' }), ['-p', '-c', '--', 'x']);
  assert.deepEqual(buildOneShotArgs({ task: 'x', session: 'abc' }), ['-p', '--session-id', 'abc', '--', 'x']);
  assert.deepEqual(
    buildOneShotArgs({ task: 'x', session: 'abc', model: 'm', thinking: 'low', approve: true }),
    ['-p', '--session-id', 'abc', '--model', 'm', '--thinking', 'low', '--approve', '--', 'x'],
  );
});

test('resolveLegacySessionMode：affinity 解析成确定的会话 id', () => {
  assert.match(resolveLegacySessionMode('affinity', '/repo', 's1'), /^zc-[0-9a-f]{12}$/);
  assert.equal(resolveLegacySessionMode('none', '/repo', 's1'), 'none');
  assert.equal(resolveLegacySessionMode('continue', '/repo', 's1'), 'continue');
  assert.equal(resolveLegacySessionMode('abc', '/repo', 's1'), 'abc');
});

test('formatStats：包含 token / 上下文 / 成本', () => {
  const text = formatStats({
    tokens: { input: 10, output: 5, cacheRead: 3, total: 18 },
    cost: 0.0123,
    contextUsage: { tokens: 500, contextWindow: 1000, percent: 50 },
  });
  assert.match(text, /in 10 \/ out 5 \/ total 18/);
  assert.match(text, /cacheRead 3/);
  assert.match(text, /context 50\.0%/);
  assert.match(text, /cost \$0\.0123/);
  assert.equal(formatStats(null), null);
});

function legacyDeps(overrides = {}, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-legacy-'));
  const deps = {
    config: {
      bin: FAKE_PI,
      env: { ...process.env, ...env },
      artifactDir: dir,
      maxArtifactBytes: 1024 * 1024,
    },
    log: () => {},
    progress: () => {},
    zcodeSessionId: 's1',
    registerCancel: () => () => {},
    summarize: async () => 'summary-from-test',
    ...overrides,
  };
  return { deps, dir };
}

test('runLegacy：成功时返回 stdout 与 exit=0', async () => {
  const { deps, dir } = legacyDeps();
  try {
    const res = await runLegacy({
      task: 'hello',
      cwd: '/tmp',
      args: { outputMode: 'full' },
      timeoutS: 10,
      deps,
      sessionMode: 'none',
    });
    assert.equal(res.ok, true);
    assert.match(res.text, /^\[pi\] exit=0 mode=oneshot/);
    assert.match(res.text, /fake-oneshot-ok/);
    assert.match(res.text, /--no-session/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runLegacy：非零退出码标记失败', async () => {
  const { deps, dir } = legacyDeps({}, { FAKE_PI_ONESHOT_EXIT: '1' });
  try {
    const res = await runLegacy({
      task: 'hello',
      cwd: '/tmp',
      args: { outputMode: 'full' },
      timeoutS: 10,
      deps,
      sessionMode: 'none',
    });
    assert.equal(res.ok, false);
    assert.match(res.text, /^\[pi\] exit=1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runLegacy：超时返回 exit=124 并杀进程', async () => {
  const { deps, dir } = legacyDeps({}, { FAKE_PI_ONESHOT_SLEEP_MS: '5000' });
  try {
    const started = Date.now();
    const res = await runLegacy({
      task: 'slow',
      cwd: '/tmp',
      args: { outputMode: 'full' },
      timeoutS: 1,
      deps,
      sessionMode: 'none',
    });
    assert.equal(res.ok, false);
    assert.match(res.text, /exit=124 mode=oneshot .*TIMEOUT/);
    assert.ok(Date.now() - started < 4000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runLegacy：artifact 模式落盘并给出路径', async () => {
  const { deps, dir } = legacyDeps();
  try {
    const res = await runLegacy({
      task: 'hello',
      cwd: '/tmp',
      args: { outputMode: 'artifact' },
      timeoutS: 10,
      deps,
      sessionMode: 'none',
    });
    assert.ok(res.artifactPath);
    assert.match(res.text, /artifact: \//);
    assert.match(res.text, /完整输出已写入 artifact/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
