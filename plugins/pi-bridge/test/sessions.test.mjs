import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import {
  SessionManager,
  buildRpcArgs,
  deriveSessionId,
  normalizeSessionMode,
  sessionIdentity,
} from '../lib/sessions.mjs';

const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));

function makeManager(overrides = {}) {
  return new SessionManager({
    bin: FAKE_PI,
    maxSessions: 4,
    idleMs: 60_000,
    log: () => {},
    env: { ...process.env },
    ...overrides,
  });
}

test('deriveSessionId：稳定、可区分', () => {
  const a = deriveSessionId('/repo', 'sess-1');
  assert.equal(a, deriveSessionId('/repo', 'sess-1'));
  assert.notEqual(a, deriveSessionId('/repo', 'sess-2'));
  assert.notEqual(a, deriveSessionId('/other', 'sess-1'));
  assert.match(a, /^zc-[0-9a-f]{12}$/);
});

test('normalizeSessionMode：默认亲和，其余模式显式', () => {
  assert.deepEqual(normalizeSessionMode(undefined), { mode: 'affinity' });
  assert.deepEqual(normalizeSessionMode('none'), { mode: 'none' });
  assert.deepEqual(normalizeSessionMode('continue'), { mode: 'continue' });
  assert.deepEqual(normalizeSessionMode('abc-123'), { mode: 'explicit', id: 'abc-123' });
});

test('sessionIdentity：none 不进池；continue/显式/亲和各有独立键', () => {
  const base = { cwd: '/repo', zcodeSessionId: 's1' };
  assert.equal(sessionIdentity({ ...base, session: 'none' }).poolKey, null);

  const cont = sessionIdentity({ ...base, session: 'continue' });
  assert.match(cont.poolKey, /::continue$/);

  const explicit = sessionIdentity({ ...base, session: 'my-session' });
  assert.match(explicit.poolKey, /::id:my-session$/);
  assert.equal(explicit.piSessionId, 'my-session');

  const affinity = sessionIdentity({ ...base });
  assert.equal(affinity.piSessionId, deriveSessionId('/repo', 's1'));
});

test('sessionIdentity：工具白名单进键，避免沿用旧白名单', () => {
  const base = { cwd: '/repo', zcodeSessionId: 's1' };
  const readonly = sessionIdentity({ ...base, tools: 'read' });
  const full = sessionIdentity({ ...base, tools: 'read,bash' });
  assert.notEqual(readonly.poolKey, full.poolKey);
});

test('buildRpcArgs：模式、模型、思考等级、信任、工具', () => {
  const identity = sessionIdentity({ cwd: '/repo', zcodeSessionId: 's1', session: 'abc' });
  assert.deepEqual(
    buildRpcArgs({ identity, model: 'm/1', thinking: 'high', approve: true, tools: 'read' }),
    ['--mode', 'rpc', '--session-id', 'abc', '--model', 'm/1', '--thinking', 'high', '--approve', '--tools', 'read'],
  );

  const cont = sessionIdentity({ cwd: '/repo', zcodeSessionId: 's1', session: 'continue' });
  assert.deepEqual(buildRpcArgs({ identity: cont }), ['--mode', 'rpc', '-c']);

  const none = sessionIdentity({ cwd: '/repo', zcodeSessionId: 's1', session: 'none' });
  assert.deepEqual(buildRpcArgs({ identity: none }), ['--mode', 'rpc', '--no-session']);
});

test('acquire：同一键复用同一进程', async () => {
  const manager = makeManager();
  try {
    const a = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's1', session: 'affinity' });
    const b = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's1', session: 'affinity' });
    assert.equal(a.reused, false);
    assert.equal(b.reused, true);
    assert.equal(a.session, b.session);
    assert.equal(manager.size, 1);
  } finally {
    await manager.closeAll();
  }
});

test('acquire：不同 ZCode 会话互不串扰', async () => {
  const manager = makeManager();
  try {
    const a = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's1' });
    const b = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's2' });
    assert.notEqual(a.session, b.session);
    assert.equal(manager.size, 2);
  } finally {
    await manager.closeAll();
  }
});

test('acquire：超过上限按 LRU 淘汰空闲会话', async () => {
  const manager = makeManager({ maxSessions: 2 });
  try {
    const a = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 'a' });
    const b = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 'b' });
    a.session.touch();
    const before = a.session.lastUsedAt;
    b.session.lastUsedAt = before - 1000;
    const c = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 'c' });
    assert.equal(manager.size, 2);
    assert.equal(b.session.alive, false);
    assert.equal(a.session.alive, true);
    assert.equal(c.session.alive, true);
  } finally {
    await manager.closeAll();
  }
});

test('acquire：全部在运行时等待空位，超时后明确报错', async () => {
  const manager = makeManager({ maxSessions: 1, acquireTimeoutMs: 120 });
  try {
    const a = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 'a' });
    const running = a.session.runExclusive(() => new Promise((resolve) => setTimeout(resolve, 500)));
    await assert.rejects(
      manager.acquire({ cwd: '/tmp', zcodeSessionId: 'b', waitMs: 120 }),
      /会话池已满/,
    );
    await running;
  } finally {
    await manager.closeAll();
  }
});

test('acquire：等待期间会话释放后成功（不再直接失败）', async () => {
  const manager = makeManager({ maxSessions: 1, acquireTimeoutMs: 3000 });
  try {
    const a = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 'a' });
    const running = a.session.runExclusive(
      () => new Promise((resolve) => setTimeout(resolve, 250)),
    );
    const started = Date.now();
    const b = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 'b', waitMs: 3000 });
    assert.ok(Date.now() - started >= 150, '应当等待而不是立即返回');
    assert.equal(b.session.alive, true);
    assert.equal(manager.size, 1);
    await running;
  } finally {
    await manager.closeAll();
  }
});

test('sweep：空闲超时回收', async () => {
  let now = 1_000_000;
  const manager = makeManager({ idleMs: 1000, now: () => now });
  try {
    const { session } = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's1' });
    now += 500;
    await manager.sweep();
    assert.equal(session.alive, true);
    now += 1000;
    await manager.sweep();
    assert.equal(session.alive, false);
    assert.equal(manager.size, 0);
  } finally {
    await manager.closeAll();
  }
});

test('session=none：不进池，releaseEphemeral 后关闭', async () => {
  const manager = makeManager();
  try {
    const { session } = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's1', session: 'none' });
    assert.equal(manager.size, 0);
    assert.equal(manager.ephemeral.size, 1);
    await manager.releaseEphemeral(session);
    assert.equal(manager.ephemeral.size, 0);
    assert.equal(session.alive, false);
  } finally {
    await manager.closeAll();
  }
});

test('runs 注册表：active / queued / 注销', async () => {
  const manager = makeManager();
  try {
    const { session } = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's1' });
    const cancel = () => {};
    session.registerRun({ runId: 'run-a', state: 'queued', taskPreview: 'A', startedAt: Date.now(), cancel });
    session.registerRun({ runId: 'run-b', state: 'queued', taskPreview: 'B', startedAt: Date.now(), cancel });

    assert.equal(session.activeRun, null);
    assert.deepEqual(session.queuedRuns().map((run) => run.runId), ['run-a', 'run-b']);

    session.markRunning('run-a');
    assert.equal(session.activeRun.runId, 'run-a');
    assert.deepEqual(session.queuedRuns().map((run) => run.runId), ['run-b']);

    session.unregisterRun('run-a');
    assert.equal(session.activeRun, null);
    assert.deepEqual([...session.runs.keys()], ['run-b']);
  } finally {
    await manager.closeAll();
  }
});

test('runExclusive：串行执行，异常也释放队列', async () => {
  const manager = makeManager();
  try {
    const { session } = await manager.acquire({ cwd: '/tmp', zcodeSessionId: 's1' });
    const order = [];
    const first = session.runExclusive(async () => {
      order.push('a-start');
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push('a-end');
      throw new Error('boom');
    });
    const second = session.runExclusive(async () => {
      order.push('b');
      return 'ok';
    });
    await assert.rejects(first, /boom/);
    assert.equal(await second, 'ok');
    assert.deepEqual(order, ['a-start', 'a-end', 'b']);
  } finally {
    await manager.closeAll();
  }
});
