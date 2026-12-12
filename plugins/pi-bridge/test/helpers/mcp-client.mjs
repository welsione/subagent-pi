/**
 * 测试用 MCP stdio 客户端：直接驱动 server.mjs。
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LineSplitter } from '../../lib/protocol.mjs';

export const SERVER_PATH = fileURLToPath(new URL('../../server.mjs', import.meta.url));
export const FAKE_PI_PATH = fileURLToPath(new URL('../fixtures/fake-pi.mjs', import.meta.url));

export class McpClient {
  constructor({ env = {}, cwd = '/tmp', server = SERVER_PATH } = {}) {
    this.child = spawn(process.execPath, [server], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.stderr = '';
    this.progress = [];
    this.logs = [];
    this._splitter = new LineSplitter();
    this._pending = new Map();
    this._seq = 0;

    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });
    this.child.stdout.on('data', (chunk) => {
      for (const line of this._splitter.push(chunk)) {
        if (!line.trim()) continue;
        const record = JSON.parse(line);
        this._handle(record);
      }
    });
  }

  _handle(record) {
    if (record.method === 'notifications/progress') {
      this.progress.push(record.params);
      return;
    }
    if (record.method === 'notifications/message') {
      this.logs.push(record.params);
      return;
    }
    const pending = this._pending.get(record.id);
    if (!pending) return;
    this._pending.delete(record.id);
    if (record.error) pending.reject(new Error(record.error.message));
    else pending.resolve(record.result);
  }

  request(method, params = {}, meta) {
    const id = ++this._seq;
    const payload = { jsonrpc: '2.0', id, method, params };
    if (meta) payload.params = { ...params, _meta: meta };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    return new Promise((resolve, reject) => this._pending.set(id, { resolve, reject }));
  }

  initialize() {
    return this.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test' } });
  }

  tool(name, args = {}, meta) {
    return this.request('tools/call', { name, arguments: args }, meta);
  }

  cancel(requestId) {
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } })}\n`,
    );
  }

  /** 拿到刚发出的请求 id，用于取消。 */
  get lastRequestId() {
    return this._seq;
  }

  async stop() {
    if (this.child.exitCode !== null) return this.child.exitCode;
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    this.child.stdin.end();
    const code = await Promise.race([
      exited,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), 20_000);
        timer.unref?.();
      }),
    ]);
    if (code === 'timeout') this.child.kill('SIGKILL');
    return code;
  }
}

/** 等一个 tools/call 的结果，同时暴露 requestId 供取消。 */
export function startToolCall(client, name, args, meta) {
  const id = client._seq + 1;
  const promise = client.tool(name, args, meta);
  return { id, promise };
}
