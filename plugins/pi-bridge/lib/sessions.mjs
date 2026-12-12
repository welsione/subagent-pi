/**
 * 长驻 pi RPC 进程池 + 会话亲和。
 *
 * 键：`(cwd, ZCode 会话 id)` → 一个 pi 会话；同一 ZCode 会话的多次委托自动续接。
 * - 默认：pi 会话 id 稳定派生为 `zc-<hash>`，进程回收后仍能 `--session-id` 恢复。
 * - `session: "none"`：临时会话，不进池，调用结束即关闭。
 * - `session: "continue"`：`-c` 续接该目录最近一次 pi 会话。
 * - `session: "<id>"`：显式指定 pi 会话 id。
 *
 * 池上限 `maxSessions`（默认 4），超限按 LRU 淘汰空闲会话；空闲超过 `idleMs` 回收。
 */

import { createHash } from 'node:crypto';
import { RpcProcess } from './rpc-client.mjs';

/** 把任意 ZCode 会话/目录映射成稳定、可读的 pi 会话 id。 */
export function deriveSessionId(cwd, zcodeSessionId) {
  const digest = createHash('sha1').update(`${cwd}|${zcodeSessionId}`).digest('hex');
  return `zc-${digest.slice(0, 12)}`;
}

export function normalizeSessionMode(session) {
  const raw = String(session ?? '').trim();
  if (!raw || raw === 'affinity' || raw === 'auto') return { mode: 'affinity' };
  if (raw === 'none') return { mode: 'none' };
  if (raw === 'continue') return { mode: 'continue' };
  return { mode: 'explicit', id: raw };
}

/**
 * 计算会话池键。tools 也进键：RPC 的 --tools 只在启动时生效，
 * 不同白名单必须落在不同进程，否则第二次调用会悄悄沿用旧白名单。
 */
export function sessionIdentity({ cwd, zcodeSessionId, session, tools }) {
  const mode = normalizeSessionMode(session);
  const toolKey = tools ? `::tools:${tools}` : '';
  if (mode.mode === 'none') return { mode, poolKey: null, piSessionId: null };
  if (mode.mode === 'continue') {
    // `-c` 的语义是“该目录最近一次会话”，与具体 ZCode 会话无关；
    // 按 cwd 共享一个进程，避免两个进程同时续接同一个 pi 会话文件。
    return { mode, poolKey: `${cwd}::continue${toolKey}`, piSessionId: null };
  }
  const id = mode.mode === 'explicit' ? mode.id : deriveSessionId(cwd, zcodeSessionId);
  return { mode, poolKey: `${cwd}::id:${id}${toolKey}`, piSessionId: id };
}

/** 供测试注入：把 pi 启动参数从执行逻辑里拆出来。 */
export function buildRpcArgs({ identity, model, thinking, approve, tools }) {
  const argv = ['--mode', 'rpc'];
  if (identity.mode.mode === 'none') argv.push('--no-session');
  else if (identity.mode.mode === 'continue') argv.push('-c');
  else argv.push('--session-id', identity.piSessionId);

  if (model) argv.push('--model', String(model));
  if (thinking) argv.push('--thinking', String(thinking));
  if (approve) argv.push('--approve');
  if (tools) argv.push('--tools', String(tools));
  return argv;
}

export class PiSession {
  constructor({ key, cwd, piSessionId, rpc, log = () => {}, now = Date.now }) {
    this.key = key;
    this.cwd = cwd;
    this.piSessionId = piSessionId;
    this.rpc = rpc;
    this.log = log;
    this.now = now;
    this.createdAt = now();
    this.lastUsedAt = this.createdAt;
    this.busy = false;
    this.closed = false;
    this._pending = 0;
    this._queue = Promise.resolve();
    this.runs = new Map(); // runId -> { runId, state, taskPreview, startedAt, cancel }
    this._runningRunId = null;
  }

  get alive() {
    return !this.closed && this.rpc.alive;
  }

  touch() {
    this.lastUsedAt = this.now();
  }

  /** 注册一次委托（含排队中），供 pi_status / pi_abort 按 run id 定位。 */
  registerRun(run) {
    this.runs.set(run.runId, run);
    return run;
  }

  unregisterRun(runId) {
    if (this._runningRunId === runId) this._runningRunId = null;
    this.runs.delete(runId);
  }

  markRunning(runId) {
    const run = this.runs.get(runId);
    if (run) run.state = 'running';
    this._runningRunId = runId;
  }

  get activeRun() {
    if (!this._runningRunId) return null;
    return this.runs.get(this._runningRunId) ?? null;
  }

  queuedRuns() {
    return [...this.runs.values()].filter((run) => run.state === 'queued');
  }

  /**
   * 同一个 pi 进程不能并发跑两个 prompt，这里做串行化（按到达顺序）。
   * busy 在调用瞬间同步置位：排队中的会话也不算“空闲”，不能被 LRU 淘汰。
   */
  runExclusive(fn) {
    this._pending += 1;
    this.busy = true;
    const previous = this._queue;
    let release;
    this._queue = new Promise((resolve) => {
      release = resolve;
    });

    return (async () => {
      await previous.catch(() => {});
      try {
        return await fn();
      } finally {
        this._pending -= 1;
        this.busy = this._pending > 0;
        this.touch();
        release();
      }
    })();
  }

  async close({ graceMs = 3000 } = {}) {
    this.closed = true;
    return this.rpc.close({ graceMs });
  }
}

export class SessionManager {
  /**
   * @param {{
   *   bin: string,
   *   maxSessions?: number,
   *   idleMs?: number,
   *   defaultModel?: string,
   *   env?: NodeJS.ProcessEnv,
   *   log?: (...args: any[]) => void,
   *   now?: () => number,
   *   uiPolicy?: 'deny' | 'ignore',
   *   createRpc?: (opts: any) => RpcProcess,
   * }} opts
   */
  constructor({
    bin,
    maxSessions = 4,
    idleMs = 30 * 60 * 1000,
    defaultModel,
    env,
    log = () => {},
    now = Date.now,
    uiPolicy = 'deny',
    acquireTimeoutMs = 120_000,
    maxLineBytes,
    createRpc = (opts) => new RpcProcess(opts),
  }) {
    this.bin = bin;
    this.maxSessions = Math.max(1, Math.trunc(maxSessions) || 1);
    this.idleMs = Math.max(1000, Math.trunc(idleMs) || 30 * 60 * 1000);
    this.defaultModel = defaultModel;
    this.env = env;
    this.log = log;
    this.now = now;
    this.uiPolicy = uiPolicy;
    this.acquireTimeoutMs = Math.max(0, Math.trunc(acquireTimeoutMs) || 0);
    this.maxLineBytes = maxLineBytes;
    this.createRpc = createRpc;
    this.pool = new Map();
    this.ephemeral = new Set();
  }

  get size() {
    return this.pool.size;
  }

  /** 查活跃会话（不创建）。 */
  peek(opts) {
    const identity = sessionIdentity({
      cwd: opts.cwd,
      zcodeSessionId: opts.zcodeSessionId,
      session: opts.session,
      tools: opts.tools,
    });
    if (!identity.poolKey) return { identity, session: null };
    const session = this.pool.get(identity.poolKey);
    return { identity, session: session?.alive ? session : null };
  }

  /** 找该目录下正在运行的临时会话（session=none），供 status/abort/steer 使用。 */
  findEphemeral(cwd) {
    for (const session of this.ephemeral) {
      if (session.alive && session.cwd === cwd) return session;
    }
    return null;
  }

  /**
   * 取得（必要时创建）一个可用会话。
   * 池满且全部在运行时按 acquireTimeoutMs 等待空位（默认 120s），超时才报错。
   * @returns {Promise<{session: PiSession, reused: boolean, identity: ReturnType<typeof sessionIdentity>}>}
   */
  async acquire(opts) {
    const identity = sessionIdentity({
      cwd: opts.cwd,
      zcodeSessionId: opts.zcodeSessionId,
      session: opts.session,
      tools: opts.tools,
    });
    const model = opts.model || this.defaultModel;

    if (!identity.poolKey) {
      const session = await this._spawn({ identity, model, opts, key: `ephemeral:${this.now()}` });
      this.ephemeral.add(session);
      return { session, reused: false, identity };
    }

    const waitMs = Math.max(0, Number(opts.waitMs ?? this.acquireTimeoutMs) || 0);
    const deadline = this.now() + waitMs;

    for (;;) {
      const existing = this.pool.get(identity.poolKey);
      if (existing?.alive) {
        existing.touch();
        return { session: existing, reused: true, identity };
      }
      if (existing) this.pool.delete(identity.poolKey);

      await this.sweep();
      if (this.pool.size < this.maxSessions) {
        const session = await this._spawn({ identity, model, opts, key: identity.poolKey });
        this.pool.set(identity.poolKey, session);
        return { session, reused: false, identity };
      }

      const victim = this._pickEviction();
      if (victim) {
        this.log(`会话池已满，淘汰最久未用会话：${victim.key}`);
        await this._retire(victim);
        continue;
      }

      const remaining = deadline - this.now();
      if (remaining <= 0) {
        throw new Error(
          `pi 会话池已满（${this.maxSessions}），且全部在运行中；等待 ${Math.round(waitMs / 1000)}s 后仍无空位。` +
            '请稍后再试、提高 PI_BRIDGE_MAX_SESSIONS，或先 pi_abort 结束一个任务。',
        );
      }
      this.log(`会话池已满，等待空位（剩余 ${Math.round(remaining / 1000)}s）`);
      await delay(Math.min(250, remaining));
    }
  }

  /** 淘汰候选：优先最久未用的空闲会话；全部忙时返回 null。 */
  _pickEviction() {
    let victim = null;
    for (const session of this.pool.values()) {
      if (session.busy) continue;
      if (!victim || session.lastUsedAt < victim.lastUsedAt) victim = session;
    }
    return victim;
  }

  async _spawn({ identity, model, opts, key }) {
    const args = buildRpcArgs({
      identity,
      model,
      thinking: opts.thinking,
      approve: opts.approve,
      tools: opts.tools,
    });
    const rpc = this.createRpc({
      bin: this.bin,
      args,
      cwd: opts.cwd,
      env: this.env,
      log: this.log,
      uiPolicy: this.uiPolicy,
      maxLineBytes: this.maxLineBytes,
    });

    const session = new PiSession({
      key,
      cwd: opts.cwd,
      piSessionId: identity.piSessionId,
      rpc,
      log: this.log,
      now: this.now,
    });

    const onExit = (info) => {
      if (session.closed) return;
      this.log(
        `pi 会话异常退出：key=${session.key} code=${info.code ?? '?'}${
          info.signal ? ` signal=${info.signal}` : ''
        }`,
      );
      session.closed = true;
      if (this.pool.get(session.key) === session) this.pool.delete(session.key);
      this.ephemeral.delete(session);
    };
    rpc.once('exit', onExit);

    this.log(`启动 pi RPC：cwd=${opts.cwd} args=${args.join(' ')}`);
    await rpc.start({ timeoutMs: opts.startTimeoutMs ?? 20_000 });
    return session;
  }

  async _retire(session) {
    try {
      await session.close({ graceMs: 2000 });
    } catch (e) {
      this.log(`关闭 pi 会话失败：${e?.message || e}`);
    }
    if (this.pool.get(session.key) === session) this.pool.delete(session.key);
    this.ephemeral.delete(session);
  }

  /** 回收空闲会话。 */
  async sweep() {
    const now = this.now();
    for (const session of [...this.pool.values()]) {
      if (session.busy || !session.alive) continue;
      if (now - session.lastUsedAt < this.idleMs) continue;
      this.log(`回收空闲 pi 会话：${session.key}（空闲 ${Math.round((now - session.lastUsedAt) / 1000)}s）`);
      await this._retire(session);
    }
  }

  list() {
    return [...this.pool.values()].map((s) => ({
      key: s.key,
      cwd: s.cwd,
      piSessionId: s.piSessionId,
      busy: s.busy,
      alive: s.alive,
      idleMs: this.now() - s.lastUsedAt,
      pid: s.rpc.pid,
    }));
  }

  /** 池内 + 临时会话的 PiSession 对象，供任务快照等内部视图使用。 */
  allSessions() {
    return [...this.pool.values(), ...this.ephemeral];
  }

  async closeAll({ graceMs = 2000 } = {}) {
    const all = [...this.pool.values(), ...this.ephemeral];
    this.pool.clear();
    this.ephemeral.clear();
    await Promise.all(all.map((s) => s.close({ graceMs }).catch(() => {})));
  }

  /** 一次性临时会话用完后释放。 */
  async releaseEphemeral(session) {
    if (!this.ephemeral.has(session)) return;
    this.ephemeral.delete(session);
    await session.close({ graceMs: 1500 });
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
