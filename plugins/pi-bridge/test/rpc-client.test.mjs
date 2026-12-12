import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { RpcProcess, RpcProcessError, RpcTimeoutError } from '../lib/rpc-client.mjs';

const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));

function makeRpc(env = {}, opts = {}) {
  return new RpcProcess({
    bin: FAKE_PI,
    args: ['--mode', 'rpc', '--no-session'],
    cwd: '/tmp',
    env: { ...process.env, ...env },
    log: () => {},
    ...opts,
  });
}

function waitFor(rpc, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rpc.off('event', onEvent);
      reject(new Error('等待事件超时'));
    }, timeoutMs);
    const onEvent = (event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      rpc.off('event', onEvent);
      resolve(event);
    };
    rpc.on('event', onEvent);
  });
}

test('握手：get_state 成功后才算就绪', async () => {
  const rpc = makeRpc();
  const state = await rpc.start();
  assert.equal(state.sessionId, 'fake-session-0001');
  assert.equal(rpc.alive, true);
  const exit = await rpc.close({ graceMs: 1000 });
  assert.equal(exit.code, 0);
  assert.equal(rpc.alive, false);
});

test('命令按 id 关联：慢响应不会串到别的请求', async () => {
  const rpc = makeRpc({ FAKE_PI_DELAY_STATE_MS: '80' });
  await rpc.start();
  const [state, models] = await Promise.all([
    rpc.request('get_state'),
    rpc.request('get_available_models'),
  ]);
  assert.equal(state.data.sessionId, 'fake-session-0001');
  assert.equal(models.data.models[0].id, 'fake/model');
  await rpc.close({ graceMs: 500 });
});

test('失败响应变成 RpcProcessError，带命令名', async () => {
  const rpc = makeRpc();
  await rpc.start();
  await assert.rejects(
    rpc.request('set_model', { provider: 'nope', modelId: 'nope' }),
    (e) => e instanceof RpcProcessError && /set_model/.test(e.message) && /Model not found/.test(e.message),
  );
  await rpc.close({ graceMs: 500 });
});

test('无响应命令超时后抛 RpcTimeoutError，进程仍可用', async () => {
  const rpc = makeRpc({ FAKE_PI_IGNORE: 'get_commands' });
  await rpc.start();
  await assert.rejects(rpc.request('get_commands', {}, { timeoutMs: 120 }), RpcTimeoutError);
  const state = await rpc.request('get_state');
  assert.equal(state.data.sessionId, 'fake-session-0001');
  await rpc.close({ graceMs: 500 });
});

test('握手失败：start 抛错并回收进程', async () => {
  const rpc = makeRpc({ FAKE_PI_FLAVOR: 'bad-handshake' });
  await assert.rejects(rpc.start({ timeoutMs: 2000 }), RpcProcessError);
  assert.equal(rpc.alive, false);
});

test('进程崩溃：拒绝在途命令并发出 exit', async () => {
  const rpc = makeRpc({ FAKE_PI_FLAVOR: 'crash-on-prompt' });
  await rpc.start();
  const exitEvent = new Promise((resolve) => rpc.once('exit', resolve));
  await rpc.request('prompt', { message: 'hi' });
  const exit = await exitEvent;
  assert.equal(exit.code, 3);
  await assert.rejects(rpc.request('get_state'), (e) => e instanceof RpcProcessError && e.fatal);
});

test('扩展对话框默认自动拒绝，不阻塞运行', async () => {
  const rpc = makeRpc({ FAKE_PI_FLAVOR: 'ui-dialog' });
  await rpc.start();
  const settled = waitFor(rpc, (e) => e.type === 'agent_settled');
  await rpc.request('prompt', { message: '需要确认的任务' });
  await settled;
  assert.equal(rpc.uiDialogs, 1);
  const text = await rpc.request('get_last_assistant_text');
  assert.equal(text.data.text, 'dialog-denied');
  await rpc.close({ graceMs: 500 });
});

test('事件流保留 U+2028/U+2029 与多字节字符', async () => {
  const rpc = makeRpc({ FAKE_PI_FLAVOR: 'unicode' });
  await rpc.start();
  let streamed = '';
  rpc.on('event', (event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      streamed += event.assistantMessageEvent.delta;
    }
  });
  const settled = waitFor(rpc, (e) => e.type === 'agent_settled');
  await rpc.request('prompt', { message: 'unicode' });
  await settled;
  assert.equal(streamed, 'A\u2028B\u2029C 中文🙂 done');
  await rpc.close({ graceMs: 500 });
});

test('非法 JSON 行不会打断后续记录', async () => {
  const rpc = makeRpc({ FAKE_PI_FLAVOR: 'parse-error' });
  const errors = [];
  rpc.on('protocol-error', (e) => errors.push(e));
  const state = await rpc.start();
  assert.equal(state.sessionId, 'fake-session-0001');
  assert.ok(errors.length > 0);
  await rpc.close({ graceMs: 500 });
});
