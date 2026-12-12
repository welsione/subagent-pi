#!/usr/bin/env node
/**
 * 测试用假 pi：按 pi 1.8 / 1.10 的 RPC 记录格式说话，不调用任何模型。
 *
 * 注意：夹具是协议形状的复制品，pi 升级后可能和真实行为漂移；
 * 真实行为的锚点是 test/e2e.test.mjs（需要本机 pi + 模型）。
 *
 * 行为由环境变量控制（见 test/README 或各测试用例）：
 *   FAKE_PI_FLAVOR=ok|crash-on-prompt|bad-handshake|slow|ui-dialog|unicode|parse-error|silent
 *   FAKE_PI_SLOW_MS         slow 模式下 settle 前等待的毫秒数（默认 5000）
 *   FAKE_PI_STREAM_CHUNKS   >1 时把文本拆成多段 text_delta
 *   FAKE_PI_TOOL=1          prompt 时先发一组 tool_execution 事件
 *   FAKE_PI_DELAY_STATE_MS  延迟 get_state 响应（测乱序关联）
 *   FAKE_PI_ONESHOT_TEXT    -p 模式输出的文本（默认 "fake-oneshot-ok"）
 *   FAKE_PI_ONESHOT_EXIT    -p 模式退出码（默认 0）
 *   FAKE_PI_ONESHOT_SLEEP_MS -p 模式先睡再退出
 *   FAKE_PI_IGNORE         逗号分隔的命令类型，收到后不回应（用于测超时）
 *   FAKE_PI_RPC_FAIL       =1 时 RPC 模式立即 exit(9)（用于测降级）
 *   FAKE_PI_LOG             把收到的命令追加写入该文件（每行一个 type）
 */

import { appendFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const env = process.env;
const flavor = env.FAKE_PI_FLAVOR || 'ok';

if (env.FAKE_PI_ARGV_FILE) {
  try {
    writeFileSync(env.FAKE_PI_ARGV_FILE, JSON.stringify(argv));
  } catch {
    /* ignore */
  }
}

if (argv.includes('-p')) {
  const text = env.FAKE_PI_ONESHOT_TEXT ?? 'fake-oneshot-ok';
  const sleepMs = Number(env.FAKE_PI_ONESHOT_SLEEP_MS) || 0;
  const exitCode = Number(env.FAKE_PI_ONESHOT_EXIT ?? 0);
  if (sleepMs > 0) setTimeout(() => finish(), sleepMs);
  else finish();
  function finish() {
    process.stdout.write(`${text}\n`);
    if (env.FAKE_PI_STDERR) process.stderr.write(`${env.FAKE_PI_STDERR}\n`);
    process.exit(Number.isFinite(exitCode) ? exitCode : 0);
  }
} else {
  runRpc();
}

function logCommand(type) {
  if (env.FAKE_PI_LOG) {
    try {
      appendFileSync(env.FAKE_PI_LOG, `${type}\n`);
    } catch {
      /* ignore */
    }
  }
}

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function runRpc() {
  if (env.FAKE_PI_RPC_FAIL === '1') {
    process.stderr.write('fake pi: rpc unavailable\n');
    process.exit(9);
  }
  const ignored = new Set(
    String(env.FAKE_PI_IGNORE || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const sessionIdFlag = argv.indexOf('--session-id');
  const explicitSessionId = sessionIdFlag >= 0 ? argv[sessionIdFlag + 1] : null;
  const noSession = argv.includes('--no-session');
  const sessionId = explicitSessionId || 'fake-session-0001';

  let streamed = '';
  let lastText = '';
  let messageCount = 0;
  let streaming = false;
  let settled = false;
  let aborted = false;
  let pendingDialog = null;

  const state = () => ({
    model: { id: 'fake/model', provider: 'fake', name: 'Fake Model', contextWindow: 1000 },
    thinkingLevel: 'medium',
    isStreaming: streaming,
    isCompacting: false,
    sessionFile: noSession ? null : `/tmp/fake-${sessionId}.jsonl`,
    sessionId,
    messageCount,
    pendingMessageCount: 0,
  });

  const emitSettled = (wasAborted) => {
    if (settled) return;
    settled = true;
    streaming = false;
    write({ type: 'agent_end', messages: [], willRetry: false });
    write({ type: 'agent_settled', aborted: wasAborted });
  };

  const assistantMessage = (text) => ({
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    stopReason: aborted ? 'aborted' : 'stop',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
    timestamp: Date.now(),
  });

  const respond = (id, command, data) =>
    write({ id, type: 'response', command, success: true, ...(data !== undefined ? { data } : {}) });
  const reject = (id, command, error) =>
    write({ id, type: 'response', command, success: false, error });

  const streamText = (text) => {
    write({ type: 'message_start', message: assistantMessage('') });
    const chunks = Math.max(1, Number(env.FAKE_PI_STREAM_CHUNKS) || 1);
    const size = Math.ceil(text.length / chunks);
    const parts = [];
    for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
    let index = 0;
    const pump = () => {
      if (index < parts.length) {
        write({
          type: 'message_update',
          usage: {},
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: parts[index] },
        });
        index += 1;
        setTimeout(pump, 30);
        return;
      }
      write({
        type: 'message_update',
        usage: {},
        assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: text },
      });
      const message = assistantMessage(text);
      write({ type: 'message_end', message });
      write({ type: 'turn_end', message, toolResults: [] });
      lastText = text;
      if (flavor === 'slow') {
        setTimeout(() => {
          if (pendingDialog || settled) return;
          emitSettled(aborted);
        }, Number(env.FAKE_PI_SLOW_MS) || 5000);
      } else {
        emitSettled(aborted);
      }
    };
    setTimeout(pump, 10);
  };

  const startRun = (record) => {
    streaming = true;
    settled = false;
    aborted = false;
    streamed = '';
    messageCount += 2;
    write({ type: 'agent_start' });
    write({ type: 'turn_start' });
    write({ type: 'message_start', message: { role: 'user', content: record.message, timestamp: Date.now() } });
    write({ type: 'message_end', message: { role: 'user', content: record.message, timestamp: Date.now() } });

    if (flavor === 'crash-on-prompt') {
      process.exit(3);
    }
    if (flavor === 'ui-dialog') {
      const dialogId = `dlg-${Date.now()}`;
      pendingDialog = dialogId;
      write({
        type: 'extension_ui_request',
        id: dialogId,
        method: 'confirm',
        title: 'Allow?',
        message: 'fake dialog',
      });
      return;
    }
    if (flavor === 'unicode') {
      streamText('A\u2028B\u2029C 中文🙂 done');
      return;
    }
    if (env.FAKE_PI_TOOL === '1') {
      const toolCallId = `call-fake-${messageCount}`;
      const args = { command: 'echo fake' };
      write({ type: 'tool_execution_start', toolCallId, toolName: 'bash', args });
      write({
        type: 'tool_execution_update',
        toolCallId,
        toolName: 'bash',
        args,
        partialResult: { content: [] },
      });
      write({
        type: 'tool_execution_end',
        toolCallId,
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'fake' }] },
        isError: false,
        durationMs: 3,
      });
    }
    streamText(`fake-ok: ${record.message}`);
  };

  process.stdin.setEncoding('utf8');
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      logCommand(record.type);
      if (ignored.has(record.type)) continue;

      if (flavor === 'parse-error') {
        process.stdout.write('this-is-not-json\n');
      }

      switch (record.type) {
        case 'get_state':
          if (flavor === 'bad-handshake') {
            reject(record.id, 'get_state', 'boom');
          } else {
            const delay = Number(env.FAKE_PI_DELAY_STATE_MS) || 0;
            if (delay > 0) setTimeout(() => respond(record.id, 'get_state', state()), delay);
            else respond(record.id, 'get_state', state());
          }
          break;
        case 'get_available_models':
          respond(record.id, 'get_available_models', {
            models: [
              { id: 'fake/model', provider: 'fake', name: 'Fake Model' },
              { id: 'other/model', provider: 'other', name: 'Other' },
            ],
          });
          break;
        case 'set_model':
          if (record.modelId === 'fake/model' && record.provider === 'fake') {
            respond(record.id, 'set_model', { id: 'fake/model', provider: 'fake' });
          } else {
            reject(record.id, 'set_model', `Model not found: ${record.provider}/${record.modelId}`);
          }
          break;
        case 'set_thinking_level':
          respond(record.id, 'set_thinking_level');
          break;
        case 'get_session_stats':
          respond(record.id, 'get_session_stats', {
            sessionId,
            userMessages: 1,
            assistantMessages: 1,
            toolCalls: 0,
            toolResults: 0,
            totalMessages: messageCount,
            tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
            cost: 0,
            contextUsage: { tokens: 15, contextWindow: 1000, percent: 1.5 },
          });
          break;
        case 'get_last_assistant_text':
          respond(record.id, 'get_last_assistant_text', { text: lastText || null });
          break;
        case 'prompt': {
          if (streaming) {
            reject(record.id, 'prompt', 'Agent is already streaming');
            break;
          }
          respond(record.id, 'prompt', { disposition: 'started' });
          startRun(record);
          break;
        }
        case 'steer':
        case 'follow_up':
          respond(record.id, record.type, { disposition: 'queued' });
          break;
        case 'abort':
          aborted = true;
          if (pendingDialog) {
            pendingDialog = null;
            emitSettled(true);
          } else if (streaming) {
            emitSettled(true);
          }
          respond(record.id, 'abort');
          break;
        case 'extension_ui_response':
          if (pendingDialog && record.id === pendingDialog) {
            pendingDialog = null;
            lastText = record.confirmed === true ? 'dialog-confirmed' : 'dialog-denied';
            const message = assistantMessage(lastText);
            write({ type: 'message_end', message });
            emitSettled(aborted);
          }
          break;
        default:
          if (record.id !== undefined) respond(record.id, record.type);
      }
    }
  });

  process.stdin.on('end', () => process.exit(0));
}
