/**
 * pi 版本探测：启动时跑一次 `pi --version`，用于发现协议漂移风险。
 * 已在本机验证过 1.8.x 与 1.10.x；其他版本只告警，不阻止运行。
 */

import { spawnSync } from 'node:child_process';

export const TESTED_PI_VERSIONS = ['1.8', '1.10'];
export const TESTED_PI_VERSION = TESTED_PI_VERSIONS.join(' / ');

export function parseVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { raw: match[0], major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/**
 * @returns {{version: string|null, major?: number, minor?: number, error?: string}}
 */
export function detectPiVersion({ bin, env = process.env, timeoutMs = 5000 } = {}) {
  if (!bin) return { version: null, error: 'PI_BIN 未配置' };
  try {
    const res = spawnSync(bin, ['--version'], {
      env,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error) return { version: null, error: res.error.message };
    const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const parsed = parseVersion(text);
    if (!parsed) return { version: null, error: text.slice(0, 200) || 'no version output' };
    return { version: parsed.raw, major: parsed.major, minor: parsed.minor };
  } catch (e) {
    return { version: null, error: e?.message || String(e) };
  }
}

/** 与任一测试基线（主.次）一致则不告警。 */
export function versionWarning(info, tested = TESTED_PI_VERSIONS) {
  if (!info?.version) return `无法探测 pi 版本：${info?.error || '未知原因'}`;
  const baselines = Array.isArray(tested) ? tested : [tested];
  const matched = baselines.some((baseline) => {
    const [major, minor] = String(baseline).split('.').map(Number);
    return info.major === major && info.minor === minor;
  });
  if (matched) return null;
  return `pi 版本 ${info.version} 与测试过的 ${baselines.join(' / ')}.x 不同；RPC 协议若漂移会表现为运行时报错或自动降级 -p`;
}
