/**
 * 一次性执行（`pi -p`）—— v1 路径，保留为 RPC 不可用时的降级方案。
 */

import { spawn } from 'node:child_process';
import { MAX_ARTIFACT_BYTES } from './output.mjs';

/**
 * @param {{
 *   bin: string,
 *   argv: string[],
 *   cwd: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs: number,
 *   cap?: number,
 *   onSpawn?: (child: import('node:child_process').ChildProcess) => void,
 *   heartbeatMs?: number,
 *   onHeartbeat?: (elapsedMs: number) => void,
 *   signal?: AbortSignal,
 * }} opts
 */
export function runOneShot({
  bin,
  argv,
  cwd,
  env,
  timeoutMs,
  cap = MAX_ARTIFACT_BYTES,
  onSpawn,
  heartbeatMs = 10_000,
  onHeartbeat,
  signal,
}) {
  const started = Date.now();

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, argv, {
        cwd,
        env: env ?? process.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      reject(e);
      return;
    }
    onSpawn?.(child);

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncatedOut = false;
    let truncatedErr = false;

    child.stdout.on('data', (chunk) => {
      if (outBytes < cap) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      } else {
        truncatedOut = true;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (errBytes < cap) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      } else {
        truncatedErr = true;
      }
    });

    const heartbeat = onHeartbeat
      ? setInterval(() => {
          try {
            onHeartbeat(Date.now() - started);
          } catch {
            /* ignore */
          }
        }, heartbeatMs)
      : null;

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, 'SIGKILL');
    }, timeoutMs);

    const onAbort = () => {
      timedOut = false;
      killGroup(child, 'SIGKILL');
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let settled = false;
    const cleanup = () => {
      if (heartbeat) clearInterval(heartbeat);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    });

    child.on('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        signal: sig,
        timedOut,
        aborted: Boolean(signal?.aborted) && !timedOut,
        durationMs: Date.now() - started,
        // Buffer 拼接后再统一解码，避免把跨 chunk 的 UTF-8 多字节字符切碎
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        truncatedOut: truncatedOut || outBytes >= cap,
        truncatedErr: truncatedErr || errBytes >= cap,
        argv,
        cwd,
      });
    });
  });
}

/** 终止整个进程组，避免 pi 派生的子进程变成孤儿。 */
export function killGroup(child, signal = 'SIGKILL') {
  const pid = child?.pid;
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* ignore */
    }
  }
}
