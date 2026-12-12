/**
 * 结果格式化：统计行、工具活动、三档输出（full / artifact / summary）。
 * 与执行逻辑解耦，便于单测和复用（RPC 与一次性模式共用）。
 */

import {
  ARTIFACT_HEAD_CHARS,
  ARTIFACT_TAIL_CHARS,
  capText,
  truncate,
  writeArtifact,
} from './output.mjs';

export function formatStats(stats) {
  if (!stats) return null;
  const t = stats.tokens || {};
  const parts = [`in ${num(t.input)} / out ${num(t.output)} / total ${num(t.total)}`];
  if (t.cacheRead) parts.push(`cacheRead ${num(t.cacheRead)}`);
  const cu = stats.contextUsage;
  if (cu && (cu.contextWindow || cu.tokens != null)) {
    const percent = typeof cu.percent === 'number' ? cu.percent.toFixed(1) : '?';
    parts.push(`context ${percent}% (${num(cu.tokens)}/${num(cu.contextWindow)})`);
  }
  if (typeof stats.cost === 'number') parts.push(`cost $${stats.cost.toFixed(4)}`);
  return parts.join(' | ');
}

function num(value) {
  return typeof value === 'number' ? value : 0;
}

export function toolLines(tracker) {
  return tracker
    .toolEntries()
    .map((entry) => {
      const ms = entry.durationMs != null ? ` ${entry.durationMs}ms` : '';
      const status = entry.status === 'error' ? '失败' : entry.status === 'running' ? '未完成' : 'ok';
      const target = entry.target ? `: ${entry.target}` : '';
      return `- ${entry.name}${target} (${status}${ms})`;
    })
    .join('\n');
}

/**
 * 统一三档输出。
 * @returns {{text: string, artifactPath: string|null}}
 */
export async function renderResult({ header, body, notes = [], extraTail = '', outputMode, deps }) {
  const fullBody = extraTail ? `${body}${body ? '\n\n' : ''}${extraTail}` : body;
  const noteLines = notes.filter(Boolean).map((note) => `note: ${note}`);
  const head = [header, ...noteLines].join('\n');

  if (outputMode === 'full') {
    return { text: `${head}\n\n--- output ---\n${truncate(fullBody)}`, artifactPath: null };
  }

  const fullText = `${head}\n\n--- output ---\n${fullBody}`;
  const capt = capText(fullText);
  const written = writeArtifact(deps.config.artifactDir, capt.text, {
    prefix: 'pi',
    keep: deps.config.artifactKeep,
    maxAgeMs: deps.config.artifactMaxAgeMs,
  });
  if (!written.path) {
    return {
      text: `${head}\n\nnote: artifact 写入失败（${written.error}），已回退 full 模式\n\n--- output ---\n${truncate(
        fullBody,
      )}`,
      artifactPath: null,
    };
  }

  const truncatedNote = capt.truncated
    ? `\n注意：输出超过 ${deps.config.maxArtifactBytes} 字节，artifact 已截断。`
    : '';

  if (outputMode === 'artifact') {
    const shortBody = fullBody.length <= ARTIFACT_HEAD_CHARS + ARTIFACT_TAIL_CHARS + 200;
    return {
      text: [
        head,
        `artifact: ${written.path} (${capt.text.length} chars)`,
        ...(shortBody
          ? ['--- output ---', fullBody]
          : [
              '--- head ---',
              fullBody.slice(0, ARTIFACT_HEAD_CHARS),
              '--- tail ---',
              fullBody.slice(-ARTIFACT_TAIL_CHARS),
            ]),
        '',
        truncatedNote.trim() ||
          '完整输出已写入 artifact；用 pi_read_artifact(path, offset, limit) 分页读取，避免灌满上下文。',
      ].join('\n'),
      artifactPath: written.path,
    };
  }

  // summary
  try {
    const summary = await deps.summarize(fullBody || '(empty)');
    return {
      text: [
        head,
        `artifact: ${written.path} (${capt.text.length} chars)`,
        '',
        '--- summary ---',
        summary,
        '',
        truncatedNote.trim() || '详细输出见 artifact；用 pi_read_artifact 按需读取。',
      ].join('\n'),
      artifactPath: written.path,
    };
  } catch (e) {
    deps.log(`摘要失败：${e?.message || e}`);
    return {
      text: [
        head,
        `artifact: ${written.path} (${capt.text.length} chars)`,
        `[摘要失败：${e?.message || e}]`,
        '--- head ---',
        fullBody.slice(0, ARTIFACT_HEAD_CHARS),
        '--- tail ---',
        fullBody.slice(-ARTIFACT_TAIL_CHARS),
      ].join('\n'),
      artifactPath: written.path,
    };
  }
}

export function previewCommand(argv) {
  return `pi ${argv
    .map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))
    .join(' ')
    .slice(0, 400)}`;
}

export function dur(startedAt) {
  return ((Date.now() - startedAt) / 1000).toFixed(1);
}

export function insertNote(text, note) {
  const idx = text.indexOf('\n');
  if (idx === -1) return `${text}\nnote: ${note}`;
  return `${text.slice(0, idx)}\nnote: ${note}${text.slice(idx)}`;
}
