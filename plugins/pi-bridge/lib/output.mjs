/**
 * 输出层：三档上下文隔离（full / artifact / summary）共用的截断、归档与分页读取。
 */

import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as resolvePath, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

export const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
export const FULL_HEAD_CHARS = 24_000;
export const FULL_TAIL_CHARS = 8_000;
export const ARTIFACT_HEAD_CHARS = 3_000;
export const ARTIFACT_TAIL_CHARS = 1_500;

export const OUTPUT_MODES = ['full', 'artifact', 'summary'];

export function defaultArtifactDir() {
  return process.env.PI_BRIDGE_ARTIFACT_DIR || join(homedir(), '.zcode', 'pi-bridge', 'artifacts');
}

export function normalizeOutputMode(value, fallback = 'full') {
  return OUTPUT_MODES.includes(value) ? value : fallback;
}

/** 头部 + 尾部保留，中间折叠并标注丢弃量。 */
export function truncate(text, head = FULL_HEAD_CHARS, tail = FULL_TAIL_CHARS) {
  if (!text) return '';
  if (text.length <= head + tail + 200) return text;
  return `${text.slice(0, head)}\n…[已截断 ${text.length - head - tail} 字符]…\n${text.slice(-tail)}`;
}

/** 硬上限：超出部分丢弃并标记（UTF-8 已由上游按 Buffer 拼接，不会切碎字符）。 */
export function capText(text, cap = MAX_ARTIFACT_BYTES) {
  if (text.length <= cap) return { text, truncated: false };
  return { text: text.slice(0, cap), truncated: true };
}

export const DEFAULT_ARTIFACT_KEEP = 50;
export const DEFAULT_ARTIFACT_MAX_AGE_DAYS = 7;
const DEFAULT_MAX_AGE_MS = DEFAULT_ARTIFACT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

export function ensureArtifactDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 清理历史 artifact：按数量（保留最新 N 个）和年龄（超过 N 天）双重上限。
 * 只删同前缀的 *.log，失败静默（清理不能影响主流程）。
 * @returns {number} 删除的文件数
 */
export function pruneArtifacts(
  dir,
  {
    prefix = 'pi-',
    keep = DEFAULT_ARTIFACT_KEEP,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    now = Date.now(),
  } = {},
) {
  const keepCount = Math.max(1, Math.trunc(keep) || 1);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.log')) continue;
    const path = join(dir, entry.name);
    try {
      files.push({ path, mtimeMs: statSync(path).mtimeMs });
    } catch {
      /* 已被删除 */
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let removed = 0;
  files.forEach((file, index) => {
    const tooOld = maxAgeMs > 0 && now - file.mtimeMs > maxAgeMs;
    if (index < keepCount && !tooOld) return;
    try {
      unlinkSync(file.path);
      removed += 1;
    } catch {
      /* ignore */
    }
  });
  return removed;
}

/**
 * 落盘完整输出，并按保留策略清理旧文件。
 * @returns {{path: string|null, error?: string, pruned?: number}}
 */
export function writeArtifact(
  dir,
  text,
  {
    prefix = 'pi',
    keep = DEFAULT_ARTIFACT_KEEP,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  } = {},
) {
  try {
    ensureArtifactDir(dir);
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const path = join(dir, `${prefix}-${stamp}-${randomBytes(3).toString('hex')}.log`);
    writeFileSync(path, text, 'utf8');
    const pruned = pruneArtifacts(dir, { prefix: `${prefix}-`, keep, maxAgeMs });
    return { path, ...(pruned ? { pruned } : {}) };
  } catch (e) {
    return { path: null, error: e?.message || String(e) };
  }
}

/** 列出 artifacts（按 mtime 倒序），供 pi_read_artifact list=true 使用。 */
export function listArtifacts(dir, { prefix = 'pi-', limit = 20 } = {}) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.log')) continue;
    const path = join(dir, entry.name);
    try {
      const stat = statSync(path);
      files.push({ path, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      /* 已被删除 */
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, Math.max(1, Math.trunc(limit) || 20));
}

/**
 * 分页读取 artifact，只允许 artifacts 目录（realpath 校验，防符号链接逃逸）。
 * @returns {{path: string, total: number, offset: number, returned: number, slice: string}}
 */
export function readArtifact({ dir, path, offset = 0, limit = 8000 }) {
  const raw = String(path || '').trim();
  if (!raw) throw new Error('path 必填');

  const resolved = resolvePath(raw);
  let realFile;
  try {
    realFile = realpathSync(resolved);
  } catch {
    throw new Error(`文件不存在：${resolved}`);
  }
  if (!statSync(realFile).isFile()) throw new Error(`不是文件：${resolved}`);

  let realDir;
  try {
    realDir = realpathSync(dir);
  } catch {
    realDir = resolvePath(dir); // 目录尚未创建：只做词法校验
  }
  if (realFile !== realDir && !realFile.startsWith(realDir + sep)) {
    throw new Error(`只允许读取 ${dir} 下的文件`);
  }

  const data = readFileSync(realFile, 'utf8');
  const start = Math.max(0, Math.trunc(Number(offset) || 0));
  const take = Math.min(Math.max(Math.trunc(Number(limit) || 8000), 1), 32_000);
  const slice = data.slice(start, start + take);
  return { path: resolved, total: data.length, offset: start, returned: slice.length, slice };
}

/** 从工具参数里挑一个便于阅读的目标（命令、路径等）。 */
export function toolTarget(args) {
  if (!args || typeof args !== 'object') return '';
  const candidate =
    args.command ?? args.file_path ?? args.path ?? args.pattern ?? args.query ?? args.url ?? null;
  if (typeof candidate === 'string') return candidate.replace(/\s+/g, ' ').trim().slice(0, 120);
  try {
    const json = JSON.stringify(args);
    return json.length > 120 ? `${json.slice(0, 117)}...` : json;
  } catch {
    return '';
  }
}
