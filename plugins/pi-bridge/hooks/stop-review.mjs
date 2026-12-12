#!/usr/bin/env node
/**
 * Stop hook（默认关闭）：回合结束时让 pi 审查未提交的 git 改动。
 *
 * 开关（任一即可）：
 * - 插件 userConfig.stop_review = true（作为第 1 个参数传入）
 * - 环境变量 PI_BRIDGE_STOP_REVIEW=1
 * - `node hooks/stop-review.mjs --enable`（写入插件数据目录）
 *
 * 防循环/防拖慢：
 * - 只在 git 仓库有未提交改动时运行
 * - `stop_hook_active` 为真时直接跳过（同一 Stop 链只审一次）
 * - 每个 ZCode 会话最多 3 次
 * - pi 调用 60s 超时、只给 read 工具、独立 --no-session
 * - 任何失败都 exit 0（fail-open，不阻塞会话）
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseOverride,
  readPluginOption,
  resolveDataDir,
  traceHook,
} from './plugin-options.mjs';

const MAX_DIFF_CHARS = 60_000;
const MAX_ROUNDS = 3;
const PI_TIMEOUT_MS = 60_000;

function dataDir() {
  return resolveDataDir();
}

function configPath() {
  return join(dataDir(), 'stop-review.json');
}

function statePath() {
  return join(dataDir(), 'stop-review-state.json');
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(path, value) {
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function enabledByConfigFile() {
  return readJson(configPath(), {})?.enabled === true;
}

/**
 * 开关优先级：环境变量 > 显式参数 > 插件设置（userConfig）> 开关文件 > 默认关。
 * 说明：hooks.json 里的 `${user_config.*}` 在 ZCode 中不会展开，会以字面量传进来，
 * parseOverride 对此返回 undefined，从而继续走后面的来源。
 */
function resolveEnabled(arg, cwd) {
  const env = parseOverride(process.env.PI_BRIDGE_STOP_REVIEW);
  if (env !== undefined) return { enabled: env, source: 'env' };

  const cli = parseOverride(arg);
  if (cli !== undefined) return { enabled: cli, source: 'arg' };

  const configured = readPluginOption('stop_review', { cwd });
  if (configured !== undefined) return { enabled: Boolean(configured), source: 'settings' };

  return { enabled: enabledByConfigFile(), source: 'file' };
}

function run(cmd, args, cwd, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ ok: false, stdout: '', stderr: 'spawn failed' });
      return;
    }
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolve({ ok: false, stdout: out, stderr: 'timeout' });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.length > MAX_DIFF_CHARS * 4) out = out.slice(0, MAX_DIFF_CHARS * 4);
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString('utf8');
    });
    child.on('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout: out, stderr: err });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout: out, stderr: err });
    });
  });
}

function clamp(text, max = MAX_DIFF_CHARS) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[diff 超过 ${max} 字符，已截断]…`;
}

function reviewPrompt(diff) {
  return [
    '你是严格的代码审查器。下面是当前仓库未提交的改动（diff 与未跟踪文件列表）。',
    '只关注真实缺陷与风险：逻辑错误、边界条件、资源泄漏、并发/竞态、安全（注入、路径穿越、密钥泄漏）、破坏兼容性、缺失的错误处理。',
    '不要评论风格、命名、格式。不要提出与本 diff 无关的重构。',
    '只输出严格 JSON，不要代码块、不要解释：',
    '{"ok": true|false, "issues": [{"file": "path", "issue": "一句话问题", "severity": "high|medium|low"}]}',
    '没有实质问题时 ok=true 且 issues=[]。',
    '',
    '--- diff ---',
    diff,
  ].join('\n');
}

function parseReview(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    if (typeof parsed?.ok !== 'boolean' || !Array.isArray(parsed?.issues)) return null;
    return parsed;
  } catch {
    return null;
  }
}

const MAX_ROUND_KEYS = 50;

/** 计数键：会话 + 仓库根，避免一个会话里换仓库就耗尽 3 轮配额。 */
function roundKey(sessionId, repoRoot) {
  return `${sessionId}::${repoRoot}`;
}

function bumpState(key) {
  const state = readJson(statePath(), {});
  const rounds = state && typeof state.rounds === 'object' ? state.rounds : {};
  const previous = rounds[key];
  const count = previous && typeof previous === 'object' ? Number(previous.count) || 0 : 0;
  rounds[key] = { count: count + 1, at: Date.now() };

  // 只保留最近的若干键，避免状态文件无限增长
  const entries = Object.entries(rounds)
    .filter(([, value]) => value && typeof value === 'object')
    .sort((a, b) => (Number(b[1].at) || 0) - (Number(a[1].at) || 0))
    .slice(0, MAX_ROUND_KEYS);
  writeJson(statePath(), { rounds: Object.fromEntries(entries) });
  return count + 1;
}

function roundsUsed(key) {
  const state = readJson(statePath(), {});
  const entry = state && typeof state.rounds === 'object' ? state.rounds[key] : null;
  return entry && typeof entry === 'object' ? Number(entry.count) || 0 : 0;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--status') {
    const resolved = resolveEnabled(undefined, process.cwd());
    const settings = readPluginOption('stop_review', { cwd: process.cwd() });
    process.stdout.write(
      `${JSON.stringify({
        enabled: resolved.enabled,
        source: resolved.source,
        setting: settings === undefined ? null : Boolean(settings),
        file: { enabled: enabledByConfigFile(), path: configPath() },
      })}\n`,
    );
    return;
  }
  if (argv[0] === '--enable' || argv[0] === '--disable') {
    const enabled = argv[0] === '--enable';
    const ok = writeJson(configPath(), { enabled });
    process.stdout.write(`${JSON.stringify({ enabled, path: configPath(), ok })}\n`);
    return;
  }

  let payload = {};
  try {
    const raw = readFileSync(0, 'utf8');
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    return;
  }

  // 设置/环境可能按工作区覆盖，所以先拿到 payload 再判定
  const resolved = resolveEnabled(argv[0], payload?.cwd);
  traceHook({
    hook: 'Stop',
    enabled: resolved.enabled,
    source: resolved.source,
    cwd: typeof payload?.cwd === 'string' ? payload.cwd : null,
    stopHookActive: payload?.stop_hook_active === true,
  });
  if (!resolved.enabled) return;
  if (payload?.stop_hook_active === true) return;

  // 不同版本的 hook payload 字段不完全一致，按常见键依次尝试
  const cwd = [
    payload.cwd,
    payload.workspace_path,
    payload.project_dir,
    process.env.CLAUDE_PROJECT_DIR,
    process.env.ZCODE_PROJECT_DIR,
    process.cwd(),
  ].find((dir) => typeof dir === 'string' && dir && existsSync(dir));
  if (!cwd) return;

  const git = await run('git', ['rev-parse', '--is-inside-work-tree'], cwd, 5000);
  if (!git.ok || !/true/.test(git.stdout)) return;

  const rootRes = await run('git', ['rev-parse', '--show-toplevel'], cwd, 5000);
  const repoRoot = rootRes.ok && rootRes.stdout.trim() ? rootRes.stdout.trim() : cwd;

  const status = await run('git', ['status', '--porcelain'], cwd, 10_000);
  if (!status.ok || !status.stdout.trim()) return;

  const sessionId = String(payload.session_id || payload.sessionId || 'default');
  const key = roundKey(sessionId, repoRoot);
  if (roundsUsed(key) >= MAX_ROUNDS) return;

  const [stat, diff, untracked] = await Promise.all([
    run('git', ['diff', '--stat'], cwd, 10_000),
    run('git', ['diff'], cwd, 20_000),
    run('git', ['ls-files', '--others', '--exclude-standard'], cwd, 10_000),
  ]);

  const diffText = [
    status.stdout.trim(),
    '',
    stat.stdout.trim(),
    '',
    untracked.stdout.trim() ? `未跟踪文件：\n${untracked.stdout.trim()}\n` : '',
    diff.stdout.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  if (!diffText.trim()) return;

  const bin = process.env.PI_BIN || '/opt/homebrew/bin/pi';
  const started = Date.now();
  const review = await run(
    bin,
    ['-p', '--no-session', '--tools', 'read', '--thinking', 'low', '--', reviewPrompt(clamp(diffText))],
    cwd,
    PI_TIMEOUT_MS,
  );
  if (!review.ok) return;

  const parsed = parseReview(review.stdout);
  if (!parsed || parsed.ok !== false) return;

  const issues = parsed.issues
    .filter((issue) => issue && typeof issue.issue === 'string')
    .slice(0, 8)
    .map((issue) => {
      const file = issue.file ? `${issue.file}: ` : '';
      const severity = issue.severity ? `（${issue.severity}）` : '';
      return `- ${file}${issue.issue}${severity}`;
    });
  if (issues.length === 0) return;

  bumpState(key);
  traceHook({ hook: 'Stop', enabled: true, blocked: true, issues: issues.length });

  const reason = [
    `pi 审查发现 ${issues.length} 个问题（用时 ${Math.round((Date.now() - started) / 1000)}s，未提交改动）：`,
    ...issues,
    '',
    '请修复或说明为什么可以忽略；修复后再结束。',
  ].join('\n');

  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
}

main().catch(() => {
  /* fail-open */
});
