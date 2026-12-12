/**
 * 读取 ZCode 里配置的插件 userConfig 值。
 *
 * 为什么需要这个：ZCode 对 **MCP 服务器** 的 command/args/env 会展开 `${user_config.*}`
 * （bundle 里的 yA），但对 **hook** 的 command/args 只展开 `${CLAUDE_*}` / `${ZCODE_*}`
 * （vTe），`${user_config.*}` 会原样传给脚本。所以 hook 开关不能靠模板参数，
 * 必须自己从配置里读：`plugins.options[<pluginId>][<key>]`。
 *
 * 优先级（由调用方组合）：环境变量 > 显式参数 > 插件设置 > 开关文件 > 默认值。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** hook 的插件数据目录（trace / Stop 开关文件都放这里）。 */
export function resolveDataDir() {
  return (
    process.env.PI_BRIDGE_DATA_DIR ||
    process.env.CLAUDE_PLUGIN_DATA ||
    process.env.ZCODE_PLUGIN_DATA ||
    join(homedir(), '.zcode', 'pi-bridge')
  );
}

/** 把 "1/true/yes/on"→true，"0/false/no/off"→false，其他（含未展开的模板）→undefined。 */
export function parseOverride(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return undefined;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function pick(options, key) {
  if (!options || typeof options !== 'object') return undefined;
  for (const entry of Object.values(options)) {
    if (!entry || typeof entry !== 'object') continue;
    if (Object.hasOwn(entry, key)) return parseOverride(entry[key]) ?? entry[key];
  }
  return undefined;
}

/**
 * @param {string} key userConfig 键名
 * @param {{cwd?: string, home?: string}} [ctx]
 * @returns {boolean|string|number|undefined}
 */
export function readPluginOption(key, { cwd, home = homedir() } = {}) {
  const candidates = [];
  if (cwd) candidates.push(join(cwd, '.zcode', 'config.json')); // 工作区优先
  if (home) candidates.push(join(home, '.zcode', 'cli', 'config.json'));

  for (const path of candidates) {
    const value = pick(readJson(path)?.plugins?.options, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * 轻量 hook 执行轨迹：每次 UserPromptSubmit / Stop 追加一行 JSON。
 * 用于真机核对开关是否生效（hook 的 stdout 只属于协议，不能拿来调试）。
 * 只保留最近 200 行；失败静默，绝不影响 hook 本身。
 */
export function traceHook(event) {
  if (parseOverride(process.env.PI_BRIDGE_HOOK_TRACE) === false) return;
  const path = join(resolveDataDir(), 'hook-trace.jsonl');
  const line = JSON.stringify({ at: new Date().toISOString(), ...event });
  try {
    mkdirSync(resolveDataDir(), { recursive: true });
    let lines = [];
    try {
      lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    } catch {
      /* 首次写入 */
    }
    lines.push(line);
    if (lines.length > 200) lines = lines.slice(-200);
    writeFileSync(path, `${lines.join('\n')}\n`);
  } catch {
    /* 调试信息不能影响 hook */
  }
}
