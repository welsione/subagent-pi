/**
 * pi 事件 → 可读状态：文本进度、工具调用、错误/中止/重试/压缩。
 * 纯函数式（无 IO），便于单测。
 */

import { toolTarget } from './output.mjs';

export function createTracker() {
  const toolCalls = new Map();
  const toolOrder = [];

  const state = {
    textChars: 0,
    finalText: null,
    lastAssistantText: null,
    toolCalls,
    toolOrder,
    settled: false,
    aborted: false,
    providerError: null,
    retryNote: null,
    compactionNote: null,
    toolErrors: 0,
    thinkingChars: 0,
  };

  const noteTool = (id, patch) => {
    const existing = toolCalls.get(id);
    if (existing) Object.assign(existing, patch);
    return existing;
  };

  /**
   * @returns {{message: string, force?: boolean}|null} 需要上报的 progress
   */
  const consume = (event) => {
    switch (event.type) {
      case 'message_start': {
        if (event.message?.role === 'assistant') state.textChars = 0;
        return null;
      }
      case 'message_update': {
        const update = event.assistantMessageEvent || {};
        if (update.type === 'text_delta' && update.delta) {
          state.textChars += update.delta.length;
          const tail = update.delta.replace(/\s+/g, ' ').trim().slice(-60);
          return {
            message: tail
              ? `pi 输出中… ${state.textChars} 字符：…${tail}`
              : `pi 输出中… ${state.textChars} 字符`,
          };
        }
        if (update.type === 'thinking_delta' && update.delta) {
          state.thinkingChars += update.delta.length;
          return null;
        }
        if (update.type === 'toolcall_start') {
          return { message: `pi 准备调用工具 ${update.toolName || ''}`.trim(), force: true };
        }
        return null;
      }
      case 'tool_execution_start': {
        const entry = {
          id: event.toolCallId,
          name: event.toolName || 'tool',
          target: toolTarget(event.args),
          status: 'running',
          durationMs: null,
          error: null,
        };
        toolCalls.set(event.toolCallId, entry);
        toolOrder.push(event.toolCallId);
        return {
          message: `pi 正在 ${entry.name}${entry.target ? `: ${entry.target}` : ''}`,
          force: true,
        };
      }
      case 'tool_execution_end': {
        const entry = noteTool(event.toolCallId, {
          status: event.isError ? 'error' : 'ok',
          durationMs: typeof event.durationMs === 'number' ? event.durationMs : null,
          error: event.isError ? firstText(event.result) : null,
        });
        if (event.isError) state.toolErrors += 1;
        const name = entry?.name || event.toolName || 'tool';
        const ms = entry?.durationMs != null ? ` ${entry.durationMs}ms` : '';
        return {
          message: `pi ${name} ${event.isError ? '失败' : '完成'}${ms}`,
          force: true,
        };
      }
      case 'message_end': {
        const msg = event.message;
        if (msg?.role === 'assistant') {
          const text = messageText(msg);
          if (text) state.lastAssistantText = text;
          if (msg.stopReason === 'error') {
            state.providerError = msg.errorMessage || 'provider 返回 error';
          }
          if (msg.stopReason === 'aborted') state.aborted = true;
          if (text) {
            return { message: `pi 本轮回复完成（${text.length} 字符）`, force: true };
          }
        }
        if (msg?.role === 'toolResult' && msg.isError) {
          state.toolErrors += 1;
        }
        return null;
      }
      case 'agent_settled': {
        state.settled = true;
        state.aborted = state.aborted || event.aborted === true;
        return { message: `pi ${event.aborted ? '已中止' : '任务完成'}，正在汇总结果…`, force: true };
      }
      case 'auto_retry_start': {
        state.retryNote = `重试 ${event.attempt}/${event.maxAttempts}：${event.errorMessage || ''}`.trim();
        return { message: `pi ${state.retryNote}`, force: true };
      }
      case 'auto_retry_end': {
        if (event.success === false) state.providerError = event.finalError || '重试最终失败';
        return null;
      }
      case 'compaction_start': {
        return { message: `pi 压缩上下文中（${event.reason || 'auto'}）`, force: true };
      }
      case 'compaction_end': {
        state.compactionNote = event.aborted
          ? '上下文压缩被中止'
          : event.errorMessage
            ? `上下文压缩失败：${event.errorMessage}`
            : null;
        return state.compactionNote ? { message: `pi ${state.compactionNote}`, force: true } : null;
      }
      default:
        return null;
    }
  };

  const toolEntries = () => toolOrder.map((id) => toolCalls.get(id)).filter(Boolean);

  const toolSummary = () => {
    const counts = new Map();
    for (const entry of toolEntries()) counts.set(entry.name, (counts.get(entry.name) || 0) + 1);
    return [...counts.entries()].map(([name, n]) => `${name}×${n}`).join(', ');
  };

  return {
    state,
    consume,
    toolEntries,
    toolSummary,
    lastAssistantText: () => state.lastAssistantText,
  };
}

/** 从 message.content 里拼出纯文本（跳过 thinking 与 toolCall）。 */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export function firstText(result) {
  const content = result?.content;
  if (Array.isArray(content)) {
    const text = content.find((block) => block?.type === 'text')?.text;
    if (typeof text === 'string') return text.trim().slice(0, 400);
  }
  return null;
}
