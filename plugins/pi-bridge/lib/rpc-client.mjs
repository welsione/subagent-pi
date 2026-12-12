/**
 * pi RPC 进程客户端：`pi --mode rpc` 的薄封装。
 *
 * 职责：
 * - 拉起/关闭长驻 pi 进程（独立进程组，便于整体回收）
 * - 命令按 id 关联响应（pi 的响应顺序不保证）
 * - 把会话事件原样抛给上层（事件无 id）
 * - 处理 extension_ui_request：fire-and-forget 忽略，对话框按策略自动拒绝
 * - 进程崩溃时拒绝所有在途命令并上报，由上层决定重启/降级
 *
 * 只使用 node 内置模块。
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { encodeRecord, LineSplitter } from './protocol.mjs';

const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
const STDERR_TAIL_BYTES = 64 * 1024;

export class RpcProcessError extends Error {
  constructor(message, { command, fatal = false, code } = {}) {
    super(message);
    this.name = 'RpcProcessError';
    this.command = command;
    this.fatal = fatal;
    if (code) this.code = code;
  }
}

export class RpcTimeoutError extends RpcProcessError {
  constructor(message, opts) {
    super(message, opts);
    this.name = 'RpcTimeoutError';
  }
}

/**
 * @typedef {{type: string, [key: string]: any}} RpcRecord
 */

export class RpcProcess extends EventEmitter {
  /**
   * @param {{
   *   bin: string,
   *   args?: string[],
   *   cwd: string,
   *   env?: NodeJS.ProcessEnv,
   *   log?: (...args: any[]) => void,
   *   uiPolicy?: 'deny' | 'ignore' | 'allow',
   *   maxLineBytes?: number,
   * }} opts
   */
  constructor({ bin, args = [], cwd, env, log = () => {}, uiPolicy = 'deny', maxLineBytes }) {
    super();
    this.bin = bin;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.log = log;
    this.uiPolicy = uiPolicy;
    this.maxLineBytes = maxLineBytes;

    this.child = null;
    this.running = false;
    this.closing = false;
    this.exitInfo = null;
    this.stderrTail = '';
    this.state = null;
    this.uiDialogs = 0;

    this._seq = 0;
    this._pending = new Map();
    this._stopReader = null;
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  get alive() {
    return this.running;
  }

  /** 启动进程并完成握手（get_state 成功才算就绪）。 */
  async start({ timeoutMs = 20_000 } = {}) {
    if (this.child) throw new RpcProcessError('RPC 进程已启动过，不能重复 start');

    const child = spawn(this.bin, this.args, {
      cwd: this.cwd,
      env: this.env ?? process.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.running = true;

    const splitter = new LineSplitter(
      this.maxLineBytes ? { maxLineBytes: this.maxLineBytes } : undefined,
    );
    const onData = (chunk) => {
      let lines;
      try {
        lines = splitter.push(chunk);
      } catch (e) {
        this.log(`pi 输出分帧异常：${e.message}`);
        this.emit('protocol-error', e);
        this.kill('SIGKILL');
        return;
      }
      for (const line of lines) this._onLine(line);
    };
    const onEnd = () => {
      for (const line of splitter.flush()) this._onLine(line);
    };
    child.stdout.on('data', onData);
    child.stdout.on('end', onEnd);
    child.stdout.on('error', (e) => this.log(`pi stdout 读取失败：${e.message}`));

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
      this.emit('stderr', text);
    });
    child.stderr.on('error', () => {});

    child.stdin.on('error', (e) => {
      if (!this.closing) this.log(`pi stdin 写入失败：${e.message}`);
    });

    child.on('error', (e) => {
      this._handleExit(null, null, e);
    });
    child.on('exit', (code, signal) => {
      this._handleExit(code, signal, null);
    });

    this._stopReader = () => {
      child.stdout.off('data', onData);
      child.stdout.off('end', onEnd);
    };

    try {
      const res = await this.request('get_state', {}, { timeoutMs });
      this.state = res.data ?? null;
      return this.state;
    } catch (e) {
      await this.close({ graceMs: 500 });
      throw e instanceof RpcProcessError
        ? e
        : new RpcProcessError(`pi RPC 握手失败：${e?.message || e}`, { fatal: true });
    }
  }

  /**
   * 发送一条命令并等待同 id 的响应。
   * @param {string} type
   * @param {Record<string, any>} [fields]
   * @param {{timeoutMs?: number}} [opts]
   * @returns {Promise<{success: boolean, data?: any, error?: string, command: string}>}
   */
  request(type, fields = {}, { timeoutMs = 60_000 } = {}) {
    if (!this.running || !this.child) {
      return Promise.reject(
        new RpcProcessError(`pi RPC 进程未运行，无法发送 ${type}`, { command: type, fatal: true }),
      );
    }

    const id = `rpc-${++this._seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(
          new RpcTimeoutError(`pi 命令 ${type} 超时（${timeoutMs}ms）`, {
            command: type,
            fatal: false,
            code: 'ETIMEDOUT',
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      this._pending.set(id, { resolve, reject, timer, command: type });
      try {
        this._write({ id, type, ...fields });
      } catch (e) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(e);
      }
    });
  }

  /** 只发不等（例如对 extension_ui_request 的回应）。 */
  send(record) {
    this._write(record);
  }

  _write(record) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !this.running) {
      throw new RpcProcessError(`pi stdin 已关闭，无法写入 ${record.type}`, {
        command: record?.type,
        fatal: true,
      });
    }
    stdin.write(encodeRecord(record));
  }

  _onLine(line) {
    if (!line.trim()) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (e) {
      this.log(`pi 输出不是合法 JSON，已忽略：${line.slice(0, 200)}`);
      this.emit('protocol-error', e);
      return;
    }
    this._handleRecord(rec);
  }

  _handleRecord(rec) {
    const type = rec?.type;

    if (type === 'response') {
      const id = rec.id;
      const pending = id !== undefined && id !== null ? this._pending.get(id) : undefined;
      if (pending) {
        this._pending.delete(id);
        clearTimeout(pending.timer);
        if (rec.success === false) {
          pending.reject(
            new RpcProcessError(
              `pi 命令 ${rec.command || pending.command} 失败：${rec.error || '未知错误'}`,
              { command: rec.command || pending.command },
            ),
          );
        } else {
          pending.resolve(rec);
        }
      } else if (rec.success === false) {
        // 无 id 的 parse 错误等
        this.log(`pi 报告命令失败（无匹配请求）：${rec.command} ${rec.error || ''}`.trim());
        this.emit('protocol-error', new RpcProcessError(String(rec.error || 'parse error')));
      }
      return;
    }

    if (type === 'extension_ui_request') {
      this._handleUiRequest(rec);
      return;
    }

    if (type === 'extension_ui_response') return;

    if (typeof type === 'string') this.emit('event', rec);
  }

  /**
   * 扩展 UI 交互。对话框必须回应，否则扩展会一直等（除非它自带 timeout）。
   * - deny（默认）：confirm → false，其余 → cancelled，绝不自动批准
   * - ignore：不回应，交给扩展自己的 timeout
   * - allow（需显式开启，风险自负）：confirm → true，select → 第一个选项，
   *   input/editor 无法安全代答 → cancelled
   */
  _handleUiRequest(rec) {
    if (!DIALOG_METHODS.has(rec.method)) return; // setStatus / notify / setWidget … 无需回应

    this.uiDialogs += 1;
    this.emit('ui-request', rec);
    if (this.uiPolicy === 'ignore') return;

    const response = { type: 'extension_ui_response', id: rec.id, cancelled: true };
    if (rec.method === 'confirm') {
      delete response.cancelled;
      response.confirmed = this.uiPolicy === 'allow';
    } else if (rec.method === 'select' && this.uiPolicy === 'allow') {
      const options = Array.isArray(rec.options) ? rec.options : [];
      if (options.length > 0) {
        delete response.cancelled;
        response.value = options[0];
      }
    }
    try {
      this.send(response);
    } catch {
      /* 进程已在退出，忽略 */
    }
  }

  _handleExit(code, signal, error) {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal, error: error?.message ?? null };
    this.running = false;
    this._stopReader?.();
    this._stopReader = null;

    const reason = error
      ? `pi RPC 进程启动失败：${error.message}`
      : `pi RPC 进程已退出（code=${code}${signal ? ` signal=${signal}` : ''}）`;
    const tail = this.stderrTail.trim();
    const detail = tail ? `${reason}\nstderr(tail): ${tail.slice(-2000)}` : reason;

    for (const [, pending] of this._pending) {
      clearTimeout(pending.timer);
      pending.reject(
        new RpcProcessError(`${pending.command} 未完成：${detail}`, {
          command: pending.command,
          fatal: true,
        }),
      );
    }
    this._pending.clear();
    this.emit('exit', this.exitInfo);
  }

  /** 关闭：先 EOF 让 pi 收尾，超时再 SIGTERM/SIGKILL 整个进程组。 */
  async close({ graceMs = 3000 } = {}) {
    const child = this.child;
    if (!child || this.exitInfo) return this.exitInfo;
    this.closing = true;

    const exited = new Promise((resolve) => {
      if (this.exitInfo) resolve(this.exitInfo);
      else this.once('exit', resolve);
    });

    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }

    const wait = (ms) =>
      Promise.race([
        exited.then(() => 'exit'),
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve('timeout'), ms);
          timer.unref?.();
        }),
      ]);

    if ((await wait(graceMs)) === 'exit') return this.exitInfo;

    this.kill('SIGTERM');
    if ((await wait(1000)) === 'exit') return this.exitInfo;

    this.kill('SIGKILL');
    await wait(1000);
    return this.exitInfo;
  }

  /** 向进程组发信号（detached → 负 pid 覆盖 pi 及其子进程）。 */
  kill(signal = 'SIGKILL') {
    const pid = this.child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        this.child.kill(signal);
      } catch {
        /* ignore */
      }
    }
  }
}
