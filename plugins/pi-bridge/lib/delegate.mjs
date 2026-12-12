/**
 * 委托执行：把一次工具调用翻译成 pi 的一次 run。
 *
 * v2（RPC）：长驻进程 + prompt/agent_settled + 流式 progress + abort/超时 + 统计。
 * v1（-p）  ：RPC 启动失败时自动降级，保证可用性。
 *
 * 事件解析在 tracker.mjs，结果格式化在 format.mjs；这里只做编排。
 */

import { statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { runOneShot, killGroup } from './legacy.mjs';
import { RpcProcessError, RpcTimeoutError } from './rpc-client.mjs';
import { deriveSessionId } from './sessions.mjs';
import { normalizeOutputMode, truncate } from './output.mjs';
import { createTracker, firstText } from './tracker.mjs';
import { dur, formatStats, insertNote, previewCommand, renderResult, toolLines } from './format.mjs';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_TIMEOUT = 124;

export function resolveCwd(argCwd, meta, env = process.env) {
  const raw = argCwd || meta?.workspace_path || meta?.cwd || env.ZCODE_PROJECT_DIR || process.cwd();
  const cwd = String(raw);
  try {
    if (!statSync(cwd).isDirectory()) return { error: `cwd 不是目录：${cwd}` };
  } catch {
    return { error: `cwd 不存在：${cwd}` };
  }
  return { cwd };
}

/* ------------------------------------------------------------------ *
 * 模型选择
 * ------------------------------------------------------------------ */

export function pickModel(models, wanted) {
  const w = String(wanted || '').trim();
  if (!w || !Array.isArray(models)) return null;
  const exact = models.find((m) => m.id === w);
  if (exact) return exact;
  const withProvider = models.find((m) => `${m.provider}/${m.id}` === w);
  if (withProvider) return withProvider;
  const loose = models.filter(
    (m) => typeof m.id === 'string' && (m.id.includes(w) || `${m.provider}/${m.id}`.includes(w)),
  );
  return loose.length === 1 ? loose[0] : null;
}

export async function applyModel(rpc, wanted, { timeoutMs = 15_000 } = {}) {
  const res = await rpc.request('get_available_models', {}, { timeoutMs });
  const models = res.data?.models ?? [];
  const match = pickModel(models, wanted);
  if (!match) {
    const available = models.map((m) => m.id).join(', ') || '(无)';
    throw new Error(`未知模型 ${wanted}；可用：${available}`);
  }
  await rpc.request('set_model', { provider: match.provider, modelId: match.id }, { timeoutMs });
  return match;
}


/* ------------------------------------------------------------------ *
 * RPC 执行
 * ------------------------------------------------------------------ */

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function abortRun(rpc, { graceMs, log }) {
  try {
    await rpc.request('abort', {}, { timeoutMs: graceMs });
    return true;
  } catch (e) {
    log(`abort 未确认：${e?.message || e}`);
    return false;
  }
}

/**
 * 跑一次 RPC 委托（调用方负责串行化同一会话）。
 */
async function runRpcSession({ session, runId, task, args, meta, timeoutS, deps, control, bindAbort }) {
  const { config, log, progress } = deps;
  const rpc = session.rpc;
  const tracker = createTracker();
  const startedAt = Date.now();
  const timeoutMs = timeoutS * 1000;

  // 单次调用可覆盖扩展对话框策略（会话内串行，不会互相影响）
  const uiPolicyBefore = rpc.uiPolicy;
  if (args.uiPolicy) rpc.uiPolicy = args.uiPolicy;

  const onEvent = (event) => {
    const update = tracker.consume(event);
    if (update) progress(update.message, { force: update.force === true });
  };
  rpc.on('event', onEvent);

  let settleResolve;
  let settleReject;
  const settled = new Promise((resolve, reject) => {
    settleResolve = resolve;
    settleReject = reject;
  });
  const onSettle = (event) => {
    if (event.type === 'agent_settled') settleResolve({ aborted: event.aborted === true });
  };
  const onExit = (info) => {
    settleReject(
      new RpcProcessError(
        `pi 进程在任务完成前退出（code=${info.code ?? '?'}${info.signal ? ` signal=${info.signal}` : ''}）`,
        { fatal: true },
      ),
    );
  };
  rpc.on('event', onSettle);
  rpc.once('exit', onExit);

  const uiDialogsBefore = rpc.uiDialogs;
  let cancelResolve = () => {};
  const cancelEvent = new Promise((resolve) => {
    cancelResolve = resolve;
  });

  // 取消由 delegate 层统一注册（含排队阶段），这里只负责把 abort 发给 pi。
  // 这样取消一个“还在排队”的委托不会误杀前面正在跑的任务。
  const applyCancel = () => {
    progress('收到取消请求，正在中止 pi…', { force: true });
    cancelResolve({ kind: 'cancelled' });
    void abortRun(rpc, { graceMs: config.abortGraceMs, log });
  };
  if (control.cancelled) applyCancel();
  bindAbort(applyCancel);

  try {
    if (args.model) {
      const model = await applyModel(rpc, args.model);
      log(`切换 pi 模型：${model.provider}/${model.id}`);
    }
    if (args.thinking) {
      await rpc.request('set_thinking_level', { level: String(args.thinking) }, { timeoutMs: 10_000 });
    }

    const promptRes = await rpc.request('prompt', { message: task }, { timeoutMs: config.promptAcceptMs });
    const disposition = promptRes.data?.disposition;
    if (disposition === 'handled') {
      const header = [
        `[pi] exit=0 mode=rpc duration=${dur(startedAt)}s`,
        `cwd: ${session.cwd}`,
        `run: ${runId}`,
        `session: ${session.piSessionId || '(ephemeral)'}`,
        'note: prompt 被 pi 扩展当作命令处理（disposition=handled），没有启动模型运行。',
      ].join('\n');
      return renderResult({
        header,
        body: firstText(promptRes.data) || '（命令已处理，无文本输出）',
        outputMode: args.outputMode,
        deps,
      });
    }

    // 等待 settled / 超时 / 取消
    const outcome = await waitForOutcome({
      settled,
      cancelEvent,
      timeoutMs,
      control,
    });
    if (outcome.kind !== 'settled') {
      // 超时用更短的宽限期，避免“timeout_s + 10s”才返回
      const graceMs =
        outcome.kind === 'timeout' ? config.timeoutAbortGraceMs ?? 5000 : config.abortGraceMs;
      if (outcome.kind === 'timeout') await abortRun(rpc, { graceMs, log });
      const drained = await Promise.race([
        settled.then(() => true).catch(() => false),
        delay(graceMs).then(() => false),
      ]);
      if (!drained) {
        log('abort 后仍未 settled，SIGKILL 进程组');
        rpc.kill('SIGKILL');
        await Promise.race([settled.catch(() => {}), delay(1000)]);
      }
    }

    // 收尾统计（进程可能已死，失败不影响主结果）
    const stats = await safeRequest(rpc, 'get_session_stats', config.statsMs);
    const lastTextRes = await safeRequest(rpc, 'get_last_assistant_text', config.statsMs);

    const finalText =
      lastTextRes?.data?.text ??
      tracker.state.lastAssistantText ??
      '';
    const aborted = control.cancelled || control.timedOut || tracker.state.aborted;
    const timedOut = control.timedOut;

    let exitCode = EXIT_OK;
    if (timedOut) exitCode = EXIT_TIMEOUT;
    else if (aborted || tracker.state.providerError) exitCode = EXIT_ERROR;

    const headerParts = [`[pi] exit=${exitCode} mode=rpc duration=${dur(startedAt)}s`];
    if (timedOut) headerParts.push('TIMEOUT');
    else if (aborted) headerParts.push('ABORTED');
    const header = [
      headerParts.join(' '),
      `cwd: ${session.cwd}`,
      `run: ${runId}`,
      `session: ${session.piSessionId || '(ephemeral)'}`,
      stats?.data?.sessionId ? `pi-session-id: ${stats.data.sessionId}` : null,
      tracker.state.retryNote ? `retry: ${tracker.state.retryNote}` : null,
      tracker.state.compactionNote ? `compaction: ${tracker.state.compactionNote}` : null,
      formatStats(stats?.data) ? `tokens: ${formatStats(stats.data)}` : null,
      tracker.toolSummary() ? `tools: ${tracker.toolSummary()}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    const notes = [];
    if (timedOut) notes.push(`超过 timeout_s=${timeoutS}，已中止 pi 运行`);
    if (control.cancelled) notes.push('客户端取消了本次请求');
    if (tracker.state.providerError) notes.push(`provider 错误：${tracker.state.providerError}`);
    const dialogsThisRun = rpc.uiDialogs - uiDialogsBefore;
    if (dialogsThisRun > 0) {
      const action =
        rpc.uiPolicy === 'ignore'
          ? '忽略'
          : rpc.uiPolicy === 'allow'
            ? '自动确认（confirm/select）'
            : '按默认策略拒绝';
      notes.push(`pi 扩展请求了 ${dialogsThisRun} 次交互式对话框，已${action}`);
    }

    const bodyParts = [finalText.trim() || '（pi 没有产生文本输出）'];
    const lines = toolLines(tracker);
    const extraTail = lines ? `--- tool activity ---\n${lines}` : '';

    const rendered = await renderResult({
      header,
      body: bodyParts.join('\n'),
      notes,
      extraTail,
      outputMode: args.outputMode,
      deps,
    });
    return { ...rendered, ok: exitCode === EXIT_OK };
  } finally {
    rpc.off('event', onEvent);
    rpc.off('event', onSettle);
    rpc.removeListener('exit', onExit);
    rpc.uiPolicy = uiPolicyBefore;
  }
}

async function safeRequest(rpc, type, timeoutMs) {
  if (!rpc.alive) return null;
  try {
    return await rpc.request(type, {}, { timeoutMs });
  } catch {
    return null;
  }
}

async function waitForOutcome({ settled, cancelEvent, timeoutMs, control }) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
    timer.unref?.();
  });

  const settledOutcome = settled.then(
    () => ({ kind: 'settled' }),
    (error) => ({ kind: 'error', error }),
  );

  try {
    const outcome = await Promise.race([settledOutcome, timeout, cancelEvent]);
    if (outcome.kind === 'timeout') control.timedOut = true;
    if (outcome.kind === 'error') throw outcome.error;
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * 降级：pi -p 一次性执行
 * ------------------------------------------------------------------ */

export function buildOneShotArgs({ task, session = 'none', model, thinking, approve }) {
  const argv = ['-p'];
  const mode = String(session ?? 'none');
  if (mode === 'none') argv.push('--no-session');
  else if (mode === 'continue') argv.push('-c');
  else argv.push('--session-id', mode);
  if (model) argv.push('--model', String(model));
  if (thinking) argv.push('--thinking', String(thinking));
  if (approve) argv.push('--approve');
  argv.push('--', task);
  return argv;
}

/** 一次性模式仍需把 'affinity' 解析成确定的 pi 会话 id，否则会写成 --session-id affinity。 */
export function resolveLegacySessionMode(sessionMode, cwd, zcodeSessionId) {
  const mode = String(sessionMode ?? 'none');
  if (mode === 'affinity' || mode === 'auto') return deriveSessionId(cwd, zcodeSessionId);
  return mode;
}

export async function runLegacy({
  task,
  cwd,
  args,
  timeoutS,
  deps,
  sessionMode = 'none',
  control = { cancelled: false },
  bindAbort = () => {},
  runId = null,
}) {
  const { config, log, progress } = deps;
  const argv = buildOneShotArgs({
    task,
    session: resolveLegacySessionMode(sessionMode, cwd, deps.zcodeSessionId),
    // 一次性模式也要尊重 userConfig.default_model
    model: args.model || config.defaultModel,
    thinking: args.thinking,
    approve: args.approve,
  });

  const abortController = new AbortController();
  let child = null;

  const applyCancel = () => {
    progress('收到取消请求，正在终止 pi…', { force: true });
    abortController.abort();
    if (child) killGroup(child, 'SIGKILL');
  };
  if (control.cancelled) applyCancel();
  bindAbort(applyCancel);

  const run = await runOneShot({
    bin: config.bin,
    argv,
    cwd,
    env: config.env,
    timeoutMs: timeoutS * 1000,
    onSpawn: (spawned) => {
      child = spawned;
    },
    heartbeatMs: 10_000,
    onHeartbeat: (elapsed) => progress(`pi 运行中… ${Math.round(elapsed / 1000)}s`),
    signal: abortController.signal,
  });

  const exitCode = run.timedOut ? EXIT_TIMEOUT : run.aborted || run.exitCode !== 0 ? EXIT_ERROR : EXIT_OK;
  const header = [
    `[pi] exit=${exitCode} mode=oneshot duration=${(run.durationMs / 1000).toFixed(1)}s` +
      `${run.timedOut ? ' TIMEOUT' : ''}${run.aborted ? ' ABORTED' : ''}` +
      `${run.signal ? ` signal=${run.signal}` : ''}`,
    `cwd: ${cwd}`,
    runId ? `run: ${runId}` : null,
    `cmd: ${previewCommand(argv)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const notes = [];
  if (run.timedOut) notes.push(`超过 timeout_s=${timeoutS}，已终止 pi`);
  if (run.truncatedOut || run.truncatedErr) {
    notes.push(`输出超过 ${config.maxArtifactBytes} 字节上限，已截断`);
  }

  const body = run.stdout.trim() || '（pi 没有产生文本输出）';
  const stderr = run.stderr.trim();
  const extraTail = stderr ? `--- stderr (tail) ---\n${truncate(stderr, 2000, 4000)}` : '';

  const rendered = await renderResult({
    header,
    body,
    notes,
    extraTail,
    outputMode: args.outputMode,
    deps,
  });
  if (stderr) log(`pi -p stderr(tail)：${stderr.slice(-500)}`);
  return { ...rendered, ok: exitCode === EXIT_OK };
}



/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export async function delegate({ args, meta, deps }) {
  const task = String(args.task ?? '').trim();
  if (!task) throw new Error('task 必填，且必须是非空字符串');

  const { cwd, error: cwdError } = resolveCwd(args.cwd, meta, deps.config.env);
  if (cwdError) throw new Error(cwdError);

  const timeoutS = Math.min(Math.max(Number(args.timeout_s) || deps.config.defaultTimeoutS, 5), 3600);
  const outputMode = normalizeOutputMode(args.output_mode, deps.config.defaultOutputMode);
  const sessionMode = String(args.session ?? 'none');
  const uiPolicy = ['deny', 'ignore', 'allow'].includes(args.ui_policy) ? args.ui_policy : undefined;
  const normalizedArgs = { ...args, outputMode, uiPolicy };
  const runId = `run-${randomBytes(3).toString('hex')}`;
  const runPreview = task.replace(/\s+/g, ' ').slice(0, 80);

  // 取消在入口处注册，覆盖“排队中”和“执行中”两种状态：
  // 排队中被取消 → 不再启动；执行中被取消 → 只 abort 自己这一趟。
  const control = { cancelled: false, timedOut: false };
  let abortHandler = null;
  const cancel = () => {
    if (control.cancelled) return;
    control.cancelled = true;
    if (abortHandler) abortHandler();
    else deps.progress?.('已取消：任务尚未开始', { force: true });
  };
  const unregisterCancel = deps.registerCancel?.(cancel);
  const bindAbort = (fn) => {
    abortHandler = fn;
  };
  const cancelledResult = () => ({
    text: [
      `[pi] exit=${EXIT_ERROR} mode=rpc ABORTED`,
      `cwd: ${cwd}`,
      `run: ${runId}`,
      'note: 本次请求在任务开始前被取消。',
    ].join('\n'),
    ok: false,
    artifactPath: null,
  });

  try {
    if (control.cancelled) return cancelledResult();

    if (!deps.config.rpcEnabled) {
      return await runLegacy({
        task,
        cwd,
        args: normalizedArgs,
        timeoutS,
        deps,
        sessionMode,
        control,
        bindAbort,
        runId,
      });
    }

    const zcodeSessionId = deps.zcodeSessionId;

    let acquired;
    try {
      acquired = await deps.sessions.acquire({
        cwd,
        zcodeSessionId,
        session: sessionMode,
        model: args.model,
        thinking: args.thinking,
        approve: args.approve,
        tools: args.tools || deps.config.defaultTools || undefined,
        // 池满时最多等到本次 timeout 或全局 acquire 超时
        waitMs: Math.min(deps.config.acquireTimeoutMs, timeoutS * 1000),
      });
    } catch (e) {
      // 只有“RPC 起不来/握手失败”才值得降级；池满、参数错误等应原样上报
      if (!(e instanceof RpcProcessError)) throw e;
      const note = `RPC 启动失败，已降级 pi -p：${e?.message || e}`;
      deps.log(note);
      const result = await runLegacy({
        task,
        cwd,
        args: normalizedArgs,
        timeoutS,
        deps,
        sessionMode,
        control,
        bindAbort,
        runId,
      });
      return { ...result, text: insertNote(result.text, note) };
    }

    const { session } = acquired;
    session.registerRun({
      runId,
      state: 'queued',
      taskPreview: runPreview,
      startedAt: Date.now(),
      cancel,
    });
    try {
      if (control.cancelled) return cancelledResult();
      return await session.runExclusive(() => {
        if (control.cancelled) return cancelledResult();
        session.markRunning(runId);
        return runRpcSession({
          session,
          runId,
          task,
          args: normalizedArgs,
          meta,
          timeoutS,
          deps,
          control,
          bindAbort,
        });
      });
    } catch (e) {
      if (e instanceof RpcTimeoutError) {
        return {
          text: [
            `[pi] exit=${EXIT_TIMEOUT} mode=rpc TIMEOUT`,
            `cwd: ${cwd}`,
            `run: ${runId}`,
            '',
            `pi 命令超时：${e.message}`,
          ].join('\n'),
          ok: false,
          artifactPath: null,
        };
      }
      if (e instanceof RpcProcessError) {
        return {
          text: [
            `[pi] exit=${EXIT_ERROR} mode=rpc ERROR`,
            `cwd: ${cwd}`,
            `run: ${runId}`,
            session.piSessionId ? `session: ${session.piSessionId}` : null,
            '',
            e.message,
            '',
            'RPC 进程已退出，本次任务未完成；下一次调用会重新拉起进程（pi 会话可续接）。',
          ]
            .filter(Boolean)
            .join('\n'),
          ok: false,
          artifactPath: null,
          fatal: e.fatal,
        };
      }
      throw e;
    } finally {
      session.unregisterRun(runId);
      if (deps.sessions.ephemeral.has(session)) {
        await deps.sessions.releaseEphemeral(session);
      }
    }
  } finally {
    unregisterCancel?.();
  }
}
