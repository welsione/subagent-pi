#!/usr/bin/env node
/**
 * pi-bridge MCP server — 把本地 pi 编码 agent 接成 ZCode 的子智能体。
 *
 * 传输：stdio，换行分隔的 JSON-RPC 2.0（MCP stdio transport）。
 * 依赖：无（只用 node 内置模块）。
 *
 * 两种执行模式：
 * - v2 RPC（默认）：每个 (cwd, ZCode 会话) 一个长驻 `pi --mode rpc` 进程，
 *   支持流式 progress、取消、状态查询、会话续接与统计。
 * - v1 一次性（`PI_BRIDGE_RPC=0` 或 RPC 启动失败）：`pi -p` 跑完即退。
 *
 * 环境变量：
 *   PI_BIN                        pi 可执行文件（默认 /opt/homebrew/bin/pi）
 *   PI_BRIDGE_RPC                 1/0，是否启用 RPC 模式（默认 1）
 *   PI_BRIDGE_DEFAULT_MODEL       默认模型（默认空 = 用 pi 自己的默认）
 *   PI_BRIDGE_DEFAULT_OUTPUT_MODE full / artifact / summary（默认 full）
 *   PI_BRIDGE_DEFAULT_TIMEOUT_S   默认 timeout_s（默认 600）
 *   PI_BRIDGE_ARTIFACT_DIR        artifact 目录（默认 ~/.zcode/pi-bridge/artifacts）
 *   PI_BRIDGE_MAX_SESSIONS        最长驻进程数（默认 4）
 *   PI_BRIDGE_IDLE_MS             空闲回收毫秒（默认 1800000）
 *   SPLASH_BASE_URL               summary 端点（默认 http://127.0.0.1:8320/v1）
 *   SPLASH_SUMMARY_MODEL          summary 模型（默认 qwen4）
 *   PI_BRIDGE_SUMMARY_TIMEOUT_MS  摘要超时（默认 120000）
 *
 * 注意：stdout 只能走协议消息，任何日志一律走 stderr。
 */

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRecord, LineSplitter } from './lib/protocol.mjs';
import { SessionManager } from './lib/sessions.mjs';
import {
  DEFAULT_ARTIFACT_KEEP,
  DEFAULT_ARTIFACT_MAX_AGE_DAYS,
  MAX_ARTIFACT_BYTES,
  defaultArtifactDir,
  listArtifacts,
  normalizeOutputMode,
  readArtifact,
} from './lib/output.mjs';
import { summarizerConfigFromEnv, summarizeText } from './lib/summarizer.mjs';
import { delegate, resolveCwd } from './lib/delegate.mjs';
import { formatStats } from './lib/format.mjs';
import { createLogger } from './lib/logger.mjs';
import { detectPiVersion, versionWarning } from './lib/pi-version.mjs';

export const SERVER_NAME = 'pi-bridge';
export const SERVER_VERSION = '0.5.0';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = SUPPORTED_PROTOCOLS[0];
const PATH_ENV = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

function truthy(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

export function loadConfig(env = process.env) {
  const idleMs = Number(env.PI_BRIDGE_IDLE_MS) || Number(env.PI_BRIDGE_IDLE_MINUTES) * 60_000;
  const pluginData = env.PI_BRIDGE_PLUGIN_DATA || env.ZCODE_PLUGIN_DATA || '';
  const artifactDir =
    env.PI_BRIDGE_ARTIFACT_DIR ||
    (pluginData ? join(pluginData, 'artifacts') : defaultArtifactDir());
  const keepDaysRaw = env.PI_BRIDGE_ARTIFACT_MAX_AGE_DAYS;
  const keepDays =
    keepDaysRaw === undefined || keepDaysRaw === ''
      ? DEFAULT_ARTIFACT_MAX_AGE_DAYS
      : Number(keepDaysRaw);
  const uiPolicy = ['deny', 'ignore', 'allow'].includes(env.PI_BRIDGE_UI_POLICY)
    ? env.PI_BRIDGE_UI_POLICY
    : 'deny';
  return {
    bin: env.PI_BIN || '/opt/homebrew/bin/pi',
    env: { ...env, PATH: env.PATH || PATH_ENV },
    logLevel: String(env.PI_BRIDGE_LOG_LEVEL || 'info').toLowerCase(),
    rpcEnabled: truthy(env.PI_BRIDGE_RPC, true),
    defaultModel: env.PI_BRIDGE_DEFAULT_MODEL || '',
    defaultOutputMode: normalizeOutputMode(env.PI_BRIDGE_DEFAULT_OUTPUT_MODE, 'full'),
    defaultTimeoutS: Number(env.PI_BRIDGE_DEFAULT_TIMEOUT_S) || 600,
    defaultTools: String(env.PI_BRIDGE_DEFAULT_TOOLS || '').trim(),
    artifactDir,
    artifactKeep: Number(env.PI_BRIDGE_ARTIFACT_KEEP) || DEFAULT_ARTIFACT_KEEP,
    artifactMaxAgeMs:
      Number.isFinite(keepDays) && keepDays > 0 ? keepDays * 24 * 60 * 60 * 1000 : 0,
    maxArtifactBytes: MAX_ARTIFACT_BYTES,
    maxSessions: Number(env.PI_BRIDGE_MAX_SESSIONS) || 4,
    idleMs: idleMs > 0 ? idleMs : 30 * 60 * 1000,
    acquireTimeoutMs: Number(env.PI_BRIDGE_ACQUIRE_TIMEOUT_MS) || 120_000,
    maxLineBytes: Number(env.PI_BRIDGE_MAX_LINE_BYTES) || undefined,
    promptAcceptMs: 20_000,
    abortGraceMs: 10_000,
    timeoutAbortGraceMs: Number(env.PI_BRIDGE_TIMEOUT_ABORT_GRACE_MS) || 5_000,
    statsMs: 10_000,
    uiPolicy,
    progressFallback: truthy(env.PI_BRIDGE_PROGRESS_FALLBACK, true),
    summarizer: summarizerConfigFromEnv(env),
  };
}

/* ------------------------------------------------------------------ *
 * MCP 传输
 * ------------------------------------------------------------------ */

function send(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}
function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function replyError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
}
function notifyProgress(token, progress, message) {
  send({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: token, progress, message },
  });
}

function notifyLog(message, level = 'info') {
  send({
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: { level, logger: SERVER_NAME, data: message },
  });
}

/**
 * progress 节流：默认 500ms 一次，工具事件/取消等用 force 立即发。
 * 没有 progressToken 时（客户端未注册 onProgress）退回 notifications/message，
 * 至少让客户端日志里有长任务的心跳；5s 一次，避免刷屏。
 */
export function makeProgress(meta, { fallback = true } = {}) {
  const token = meta?.progressToken;
  let seq = 0;
  let lastAt = 0;

  if (token === undefined || token === null) {
    if (!fallback) return () => {};
    return (message, { force = false } = {}) => {
      const now = Date.now();
      if (!force && now - lastAt < 5000) return;
      lastAt = now;
      try {
        notifyLog(message);
      } catch {
        /* 客户端已断开，忽略 */
      }
    };
  }

  return (message, { force = false } = {}) => {
    const now = Date.now();
    if (!force && now - lastAt < 500) return;
    lastAt = now;
    try {
      notifyProgress(token, ++seq, message);
    } catch {
      /* 客户端已断开，忽略 */
    }
  };
}

/* ------------------------------------------------------------------ *
 * 工具定义
 * ------------------------------------------------------------------ */

const SHARED_PROPS = {
  task: {
    type: 'string',
    description:
      '交给 pi 的任务/提示词。要自包含、可独立执行；pi 有自己的 read/bash/edit/write 工具，看不到当前对话。',
  },
  cwd: {
    type: 'string',
    description: 'pi 的工作目录。缺省用当前 ZCode 工作区（_meta.workspace_path）。',
  },
  model: {
    type: 'string',
    description:
      '可选，覆盖 pi 模型，例如 splash/qwen4、splash/qwen4-1m、opencode-go/deepseek-v4.1-flash。',
  },
  thinking: {
    type: 'string',
    enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    description: '可选，pi 的思考等级。',
  },
  approve: {
    type: 'boolean',
    description: '信任该目录下的 pi 项目本地文件（--approve）。新目录首次使用可能需要。',
  },
  timeout_s: {
    type: 'number',
    description: 'pi 最长运行秒数，默认 600，上限 3600；超时会先 abort，未果再 SIGKILL。',
  },
  output_mode: {
    type: 'string',
    enum: ['full', 'artifact', 'summary'],
    description:
      'full（默认）直接返回截断后的输出；artifact 完整输出落盘，只回 head/tail + 路径；summary 额外用本地模型生成要点摘要（详细内容仍落盘），实现上下文隔离。',
  },
  tools: {
    type: 'string',
    description:
      '可选，pi 工具白名单（--tools），如 "read,bash"。只在启动新 RPC 进程时生效；不同白名单使用不同会话。默认由 PI_BRIDGE_DEFAULT_TOOLS 决定（空 = 不限制）。',
  },
  ui_policy: {
    type: 'string',
    enum: ['deny', 'ignore', 'allow'],
    description:
      '可选，本次运行中 pi 扩展对话框的策略：deny（默认，自动拒绝）、ignore（不回应，等扩展自身超时）、allow（confirm→true、select→第一个选项；input/editor 仍拒绝）。allow 有风险，只在确认扩展可信时使用。',
  },
};

const SESSION_PROP = {
  type: 'string',
  description:
    '"affinity"（默认：同一 ZCode 会话自动续接同一个长驻 pi 会话）、"none"（临时会话，跑完即关）、"continue"（续接该目录最近的 pi 会话）或一个 pi session id。',
};

const TOOLS = [
  {
    name: 'pi_delegate',
    description:
      '把一个编码/执行任务委托给本地 pi CLI（默认 splash/qwen4）并在指定工作目录执行。RPC 模式下 pi 长驻、流式上报进度，同一 ZCode 会话自动续接；返回最终输出、退出码、耗时与 token 统计。适合让 pi 独立完成多步改动后再由主智能体验收。',
    inputSchema: {
      type: 'object',
      properties: { ...SHARED_PROPS, session: SESSION_PROP },
      required: ['task'],
    },
  },
  {
    name: 'pi_continue',
    description:
      '续接该工作目录最近一次 pi 会话（等价于 session="continue"），用于对上一次委托做追加修正或追问。',
    inputSchema: {
      type: 'object',
      properties: { ...SHARED_PROPS },
      required: ['task'],
    },
  },
  {
    name: 'pi_status',
    description:
      '查询该工作目录下 pi 长驻会话的状态：模型、思考等级、是否在运行、当前/排队 run、消息数、token/上下文占用、空闲时长。verbose=true 时附带诊断信息（pi 版本、artifact 目录与保留策略、日志级别、会话池、本次 _meta 键）。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: SHARED_PROPS.cwd,
        session: SESSION_PROP,
        tools: SHARED_PROPS.tools,
        verbose: {
          type: 'boolean',
          description: '可选，输出诊断信息，用于装好插件后核对版本、路径与 _meta 透传。',
        },
      },
    },
  },
  {
    name: 'pi_tasks',
    description:
      '列出当前 pi-bridge 进程内的任务快照：运行中的 run、排队中的 run、空闲会话、PID、模型、tokens/上下文。用于快速盘点“现在有哪些 pi 任务在跑”。注意 MCP server 每 ZCode 会话一个进程，所以只覆盖本会话；跨会话监控需要独立面板。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: '可选，只看该工作目录下的会话。',
        },
        include_idle: {
          type: 'boolean',
          description: '是否包含空闲会话，默认 true；false 时只列有运行/排队任务的会话。',
        },
        format: {
          type: 'string',
          enum: ['text', 'json'],
          description: '默认 text（人读表格）；json 返回结构化快照，便于程序消费。',
        },
      },
    },
  },
  {
    name: 'pi_abort',
    description:
      '中止 pi 任务。指定 run_id 时只作用于该 run：排队中的直接取消（不影响正在运行的任务），运行中的才发 abort。不指定则中止当前正在运行的 run（10 秒内未停则 SIGKILL 整个进程组）。只对 RPC 长驻会话有效。',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: {
          type: 'string',
          description: '可选，pi_status / pi_delegate 返回的 run id；用于精确取消，避免误伤同会话的其它任务。',
        },
        cwd: SHARED_PROPS.cwd,
        session: SESSION_PROP,
        tools: SHARED_PROPS.tools,
      },
    },
  },
  {
    name: 'pi_steer',
    description:
      '在 pi 正在运行时插话改变方向（steer）：消息在当前助手回合的工具调用结束后、下一次模型调用前送达。传 run_id 时只对指定 run 生效（必须是正在运行的那个）；没有运行中的任务时应改用 pi_delegate。',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '要插入的指令/纠偏文本。',
        },
        run_id: {
          type: 'string',
          description: '可选，目标 run id（pi_status 的 run: 行）。指向排队中或已结束的 run 会报错。',
        },
        cwd: SHARED_PROPS.cwd,
        session: SESSION_PROP,
        tools: SHARED_PROPS.tools,
      },
      required: ['task'],
    },
  },
  {
    name: 'pi_read_artifact',
    description:
      '分页读取 pi_delegate / pi_continue（output_mode 为 artifact 或 summary）生成的完整输出文件；传 list=true 时改为列出 artifacts 目录（按修改时间倒序）。只允许读取 pi-bridge 的 artifacts 目录。',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'artifact 文件路径（pi_delegate 返回的 artifact: 行）。list=true 时可省略。',
        },
        offset: { type: 'number', description: '起始字符偏移，默认 0。' },
        limit: { type: 'number', description: '最多返回字符数，默认 8000，上限 32000。' },
        list: {
          type: 'boolean',
          description: '为 true 时列出 artifacts 目录（文件名、大小、修改时间），不读取内容。',
        },
      },
    },
  },
];

/* ------------------------------------------------------------------ *
 * 服务
 * ------------------------------------------------------------------ */

export function createServer({ env = process.env } = {}) {
  const config = loadConfig(env);
  const logger = createLogger({ level: config.logLevel, name: SERVER_NAME });
  const log = logger.info;

  const piVersion = detectPiVersion({ bin: config.bin, env: config.env });
  const versionNote = versionWarning(piVersion);
  if (versionNote) logger.warn(versionNote);

  const sessions = new SessionManager({
    bin: config.bin,
    maxSessions: config.maxSessions,
    idleMs: config.idleMs,
    defaultModel: config.defaultModel,
    env: config.env,
    log,
    uiPolicy: config.uiPolicy,
    acquireTimeoutMs: config.acquireTimeoutMs,
    maxLineBytes: config.maxLineBytes,
  });

  const activeRuns = new Map(); // requestId -> cancel()
  let sweepTimer = null;
  let shuttingDown = false;
  let metaLogged = false;

  // ZCode 的 tool-call _meta 顶层带 session_id/root_session_id/workspace_path，
  // 同时把同一份请求上下文放在 "com.zcode/request-context" 下；两者取其一即可。
  const zcodeSessionIdOf = (meta) =>
    String(
      meta?.session_id ||
        meta?.root_session_id ||
        meta?.['com.zcode/request-context']?.session_id ||
        meta?.zcode_session_id ||
        meta?.sessionId ||
        'default',
    );

  const registerCancel = (requestId, fn) => {
    if (requestId === undefined || requestId === null) return () => {};
    activeRuns.set(requestId, fn);
    return () => activeRuns.delete(requestId);
  };

  async function delegateTool(args, meta, requestId, sessionMode) {
    const deps = {
      config,
      sessions,
      log,
      summarize: (text) => summarizeText(text, config.summarizer),
      registerCancel: (fn) => registerCancel(requestId, fn),
      progress: makeProgress(meta, { fallback: config.progressFallback }),
      zcodeSessionId: zcodeSessionIdOf(meta),
    };
    const result = await delegate({
      args: { ...args, session: sessionMode ?? args.session ?? 'affinity' },
      meta,
      deps,
    });
    return { text: result.text, ok: result.ok !== false };
  }

  const findSession = (args, cwd, meta) => {
    const { session } = sessions.peek({
      cwd,
      zcodeSessionId: zcodeSessionIdOf(meta),
      session: args.session,
      tools: args.tools,
    });
    // session=none 的临时会话不在池里，但 status/abort/steer 仍应能找到它
    return session ?? sessions.findEphemeral(cwd);
  };

  async function statusTool(args, meta) {
    const { cwd, error } = resolveCwd(args.cwd, meta, config.env);
    if (error) throw new Error(error);

    const doctor = () => [
      `pi-version: ${piVersion.version || '未知'}${versionNote ? `（${versionNote}）` : ''}`,
      `mode: ${config.rpcEnabled ? 'rpc' : 'oneshot'}`,
      `pi: ${config.bin}`,
      `artifacts: ${config.artifactDir}（keep ${config.artifactKeep} / ${Math.round(
        config.artifactMaxAgeMs / 86_400_000,
      )}d）`,
      `log-level: ${config.logLevel}`,
      `sessions: max=${config.maxSessions} acquire=${config.acquireTimeoutMs}ms`,
      `meta: ${Object.keys(meta || {}).join(',') || '(空)'}${
        meta?.progressToken !== undefined ? ' +progressToken' : ''
      }`,
    ];

    const session = findSession(args, cwd, meta);
    if (!session) {
      return {
        ok: true,
        text: [
          '[pi-status] idle',
          `cwd: ${cwd}`,
          'note: 没有活跃的 pi RPC 会话；下一次 pi_delegate 会按需启动。',
          ...(args.verbose ? doctor() : [`mode: ${config.rpcEnabled ? 'rpc' : 'oneshot'}`, `pi: ${config.bin}`]),
          `pool: ${sessions.size}/${config.maxSessions}`,
        ].join('\n'),
      };
    }

    const state = await session.rpc.request('get_state', {}, { timeoutMs: config.statsMs });
    let stats = null;
    try {
      stats = await session.rpc.request('get_session_stats', {}, { timeoutMs: config.statsMs });
    } catch {
      /* 统计失败不影响状态 */
    }
    const d = state.data || {};
    const s = stats?.data || {};
    const model = d.model ? `${d.model.id}（${d.model.provider}）` : '未选择';
    const idleS = Math.round((Date.now() - session.lastUsedAt) / 1000);
    const active = session.activeRun;
    const queued = session.queuedRuns();

    return {
      ok: true,
      text: [
        '[pi-status] running',
        `cwd: ${cwd}`,
        `session: ${session.piSessionId || '(ephemeral)'}${d.sessionId ? ` (pi ${d.sessionId})` : ''}`,
        active
          ? `run: ${active.runId}（${active.taskPreview || '…'}，${Math.round((Date.now() - active.startedAt) / 1000)}s）`
          : null,
        queued.length ? `queued: ${queued.map((run) => run.runId).join(', ')}` : null,
        `model: ${model}`,
        d.thinkingLevel ? `thinking: ${d.thinkingLevel}` : null,
        `streaming: ${d.isStreaming ? 'true' : 'false'}${d.isCompacting ? ' (compacting)' : ''}`,
        `messages: ${d.messageCount ?? '?'}${
          s.userMessages != null ? `（user ${s.userMessages} / assistant ${s.assistantMessages} / tools ${s.toolCalls}）` : ''
        }`,
        s.tokens
          ? `tokens: in ${s.tokens.input} / out ${s.tokens.output} / total ${s.tokens.total}`
          : null,
        s.contextUsage?.contextWindow
          ? `context: ${Number(s.contextUsage.percent).toFixed(1)}% (${s.contextUsage.tokens}/${s.contextUsage.contextWindow})`
          : null,
        `idle: ${idleS}s`,
        ...(args.verbose ? doctor() : []),
        `pool: ${sessions.size}/${config.maxSessions}`,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  /**
   * 任务快照：本进程内所有 pi 会话 + 运行/排队的 run。
   * 只做只读查询（get_state / get_session_stats），单条 1.5s 超时，失败不影响整体。
   */
  async function tasksTool(args) {
    let cwdFilter = null;
    if (args.cwd) {
      const resolved = resolveCwd(args.cwd, {}, config.env);
      if (resolved.error) throw new Error(resolved.error);
      cwdFilter = resolved.cwd;
    }

    const all = sessions.allSessions().filter((session) => !cwdFilter || session.cwd === cwdFilter);
    const visible = args.include_idle === false
      ? all.filter((session) => session.busy || session.activeRun || session.queuedRuns().length > 0)
      : all;

    const entries = await Promise.all(
      visible.map(async (session) => {
        let state = null;
        let stats = null;
        if (session.alive) {
          const [stateRes, statsRes] = await Promise.allSettled([
            session.rpc.request('get_state', {}, { timeoutMs: 1500 }),
            session.rpc.request('get_session_stats', {}, { timeoutMs: 1500 }),
          ]);
          if (stateRes.status === 'fulfilled') state = stateRes.value.data;
          if (statsRes.status === 'fulfilled') stats = statsRes.value.data;
        }
        const active = session.activeRun;
        const queued = session.queuedRuns();
        return {
          key: session.key,
          cwd: session.cwd,
          piSessionId: session.piSessionId,
          pid: session.rpc.pid,
          alive: session.alive,
          busy: session.busy,
          idleMs: Date.now() - session.lastUsedAt,
          active: active
            ? {
                runId: active.runId,
                taskPreview: active.taskPreview || '',
                startedAt: active.startedAt,
                elapsedMs: Date.now() - active.startedAt,
              }
            : null,
          queued: queued.map((run) => ({
            runId: run.runId,
            taskPreview: run.taskPreview || '',
            startedAt: run.startedAt,
            waitingMs: Date.now() - run.startedAt,
          })),
          model: state?.model?.id || null,
          thinking: state?.thinkingLevel || null,
          streaming: state?.isStreaming ?? null,
          messageCount: state?.messageCount ?? null,
          tokens: stats?.tokens || null,
          contextUsage: stats?.contextUsage || null,
        };
      }),
    );

    entries.sort((a, b) => {
      const rank = (entry) => (entry.active ? 0 : entry.queued.length > 0 ? 1 : 2);
      return rank(a) - rank(b) || a.cwd.localeCompare(b.cwd);
    });

    const counts = {
      sessions: entries.length,
      running: entries.filter((entry) => entry.active).length,
      queued: entries.reduce((sum, entry) => sum + entry.queued.length, 0),
      ephemeral: entries.filter((entry) => !entry.piSessionId).length,
      pool: `${sessions.size}/${config.maxSessions}`,
    };

    if (args.format === 'json') {
      return { ok: true, text: JSON.stringify({ counts, sessions: entries }, null, 2) };
    }

    if (entries.length === 0) {
      return {
        ok: true,
        text: `[pi-tasks] sessions=0 running=0 queued=0 pool=${counts.pool}\nnote: 没有可见的 pi 会话${cwdFilter ? `（cwd: ${cwdFilter}）` : ''}。`,
      };
    }

    const lines = [
      `[pi-tasks] sessions=${counts.sessions} running=${counts.running} queued=${counts.queued}` +
        `${counts.ephemeral ? ` ephemeral=${counts.ephemeral}` : ''} pool=${counts.pool}`,
    ];
    for (const entry of entries) {
      const name = entry.piSessionId || '(ephemeral)';
      lines.push(
        `${entry.active ? '●' : entry.queued.length ? '◐' : '○'} ${name}  cwd=${entry.cwd}  pid=${
          entry.pid ?? '—'
        }  model=${entry.model || '—'}  streaming=${entry.streaming === null ? '—' : entry.streaming}  idle=${Math.round(
          entry.idleMs / 1000,
        )}s`,
      );
      if (entry.active) {
        lines.push(
          `  run ${entry.active.runId}  ${(entry.active.elapsedMs / 1000).toFixed(1)}s  「${entry.active.taskPreview}」`,
        );
      }
      for (const run of entry.queued) {
        lines.push(`  queued ${run.runId}  ${Math.round(run.waitingMs / 1000)}s  「${run.taskPreview}」`);
      }
      const statsLine = formatStats({ tokens: entry.tokens, contextUsage: entry.contextUsage });
      if (statsLine) lines.push(`  tokens: ${statsLine}`);
    }
    return { ok: true, text: lines.join('\n') };
  }

  async function abortTool(args, meta) {
    const { cwd, error } = resolveCwd(args.cwd, meta, config.env);
    if (error) throw new Error(error);
    const session = findSession({ ...args, session: args.session ?? 'affinity' }, cwd, meta);
    if (!session) {
      return {
        ok: true,
        text: `[pi-abort] 没有活跃的 pi 会话（cwd: ${cwd}），无需中止。`,
      };
    }

    const requestedRunId = String(args.run_id ?? '').trim();
    if (requestedRunId) {
      const record = session.runs.get(requestedRunId);
      if (!record) {
        throw new Error(`会话里没有 run ${requestedRunId}；用 pi_status 查看当前 run / queued`);
      }
      if (record.state === 'queued') {
        // 排队中的 run 还没发给 pi，只标记取消，不能 abort 进程（否则会误伤正在跑的那个）
        record.cancel();
        return {
          ok: true,
          text: `[pi-abort] 已取消排队中的 ${requestedRunId}（尚未开始，不会影响正在运行的任务）。`,
        };
      }
      if (record.state !== 'running') {
        throw new Error(`run ${requestedRunId} 已结束（state=${record.state}）`);
      }
      // 落到下面：它就是当前 active，可以安全 abort
    }

    const active = session.activeRun;
    if (!active) {
      const queued = session.queuedRuns();
      if (queued.length > 0) {
        return {
          ok: true,
          text: `[pi-abort] 当前没有运行中的 run；排队中 ${queued.length} 个（${queued
            .map((run) => run.runId)
            .join(', ')}），可用 run_id 取消。`,
        };
      }
      return { ok: true, text: `[pi-abort] 会话空闲，没有正在运行的任务（session: ${session.piSessionId}）。` };
    }

    try {
      await session.rpc.request('abort', {}, { timeoutMs: config.abortGraceMs });
      return {
        ok: true,
        text: `[pi-abort] 已发送 abort，pi 已回到空闲（session: ${session.piSessionId}，run: ${active.runId}「${active.taskPreview || '…'}」）。`,
      };
    } catch (e) {
      session.rpc.kill('SIGKILL');
      return {
        ok: false,
        text: `[pi-abort] abort 未在 ${config.abortGraceMs}ms 内确认（${e?.message || e}），已 SIGKILL 进程组。`,
      };
    }
  }

  async function steerTool(args, meta) {
    const task = String(args.task ?? '').trim();
    if (!task) throw new Error('task 必填，且必须是非空字符串');
    const { cwd, error } = resolveCwd(args.cwd, meta, config.env);
    if (error) throw new Error(error);

    const session = findSession({ ...args, session: args.session ?? 'affinity' }, cwd, meta);
    if (!session) {
      return {
        ok: false,
        text: `[pi-steer] 没有活跃的 pi 会话（cwd: ${cwd}）。没有运行中的任务时请用 pi_delegate。`,
      };
    }

    const requestedRunId = String(args.run_id ?? '').trim();
    if (requestedRunId) {
      const record = session.runs.get(requestedRunId);
      if (!record) {
        throw new Error(`会话里没有 run ${requestedRunId}；用 pi_status 查看当前 run`);
      }
      if (record.state !== 'running') {
        throw new Error(
          `run ${requestedRunId} 当前是 ${record.state}，只有运行中的 run 才能 steer`,
        );
      }
    }

    const active = session.activeRun;
    if (!active) {
      return {
        ok: false,
        text: `[pi-steer] 会话空闲，没有可 steer 的运行中任务（session: ${session.piSessionId}）。`,
      };
    }

    const res = await session.rpc.request('steer', { message: task }, { timeoutMs: config.statsMs });
    return {
      ok: true,
      text: `[pi-steer] disposition=${res.data?.disposition ?? 'unknown'}（run: ${active.runId}「${
        active.taskPreview || '…'
      }」）`,
    };
  }

  async function callTool(name, args = {}, meta = {}, requestId) {
    switch (name) {
      case 'pi_delegate':
        return delegateTool(args, meta, requestId, undefined);
      case 'pi_continue':
        return delegateTool(args, meta, requestId, 'continue');
      case 'pi_status':
        return statusTool(args, meta);
      case 'pi_tasks':
        return tasksTool(args);
      case 'pi_abort':
        return abortTool(args, meta);
      case 'pi_steer':
        return steerTool(args, meta);
      case 'pi_read_artifact': {
        if (args.list) {
          const files = listArtifacts(config.artifactDir, { limit: args.limit || 20 });
          const lines = files.map((file) => {
            const when = new Date(file.mtimeMs).toISOString().replace('T', ' ').slice(0, 19);
            return `${when}  ${String(file.size).padStart(8)}  ${file.path}`;
          });
          return {
            ok: true,
            text: files.length
              ? `[artifacts] ${config.artifactDir}（${files.length} 个，按时间倒序）\n${lines.join('\n')}`
              : `[artifacts] ${config.artifactDir} 下没有 artifact 文件`,
          };
        }
        const info = readArtifact({
          dir: config.artifactDir,
          path: args.path,
          offset: args.offset,
          limit: args.limit,
        });
        return {
          ok: true,
          text: `[artifact] ${info.path} total=${info.total} offset=${info.offset} returned=${info.returned}\n\n${info.slice}`,
        };
      }
      default:
        throw new Error(`未知工具：${name}`);
    }
  }

  async function handleMessage(msg) {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;

    switch (method) {
      case 'initialize': {
        const want = params?.protocolVersion;
        const version = SUPPORTED_PROTOCOLS.includes(want) ? want : DEFAULT_PROTOCOL;
        reply(id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        log(
          `已初始化（协议 ${version}，客户端 ${params?.clientInfo?.name || '未知'}，` +
            `mode=${config.rpcEnabled ? 'rpc' : 'oneshot'}）`,
        );
        return;
      }

      case 'notifications/initialized':
        return;

      case 'notifications/cancelled': {
        const rid = params?.requestId;
        const cancel = rid !== undefined ? activeRuns.get(rid) : undefined;
        if (cancel) {
          log(`取消请求 ${rid}`);
          try {
            cancel();
          } catch (e) {
            log(`取消失败：${e?.message || e}`);
          }
        }
        return;
      }

      case 'ping':
        if (isRequest) reply(id, {});
        return;

      case 'tools/list':
        reply(id, { tools: TOOLS });
        return;

      case 'tools/call': {
        const tool = params?.name;
        if (!TOOLS.some((t) => t.name === tool)) {
          replyError(id, -32602, `未知工具：${tool}`);
          return;
        }
        if (!metaLogged) {
          metaLogged = true;
          const metaKeys = Object.keys(params?._meta || {});
          log(
            `tool _meta 键：${metaKeys.join(', ') || '(空)'}${
              params?._meta?.progressToken !== undefined ? ' [progressToken]' : ' [无 progressToken]'
            }`,
          );
        }
        try {
          const { text, ok } = await callTool(tool, params?.arguments || {}, params?._meta || {}, id);
          reply(id, { content: [{ type: 'text', text }], ...(ok ? {} : { isError: true }) });
        } catch (e) {
          log(`工具 ${tool} 失败：${e?.message || e}`);
          reply(id, {
            content: [{ type: 'text', text: `错误：${e?.message || e}` }],
            isError: true,
          });
        }
        return;
      }

      default:
        if (isRequest) replyError(id, -32601, `未实现的方法：${method}`);
    }
  }

  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (sweepTimer) clearInterval(sweepTimer);
    log(`关闭：${reason}`);
    await sessions.closeAll({ graceMs: 2000 }).catch(() => {});
    process.exit(0);
  }

  function start() {
    const splitter = new LineSplitter();
    let pending = 0;
    let stdinClosed = false;
    let graceTimer = null;

    const maybeShutdown = () => {
      if (!stdinClosed || pending > 0) return;
      if (graceTimer) clearTimeout(graceTimer);
      shutdown('stdin 关闭');
    };

    const onData = (chunk) => {
      let lines;
      try {
        lines = splitter.push(chunk);
      } catch (e) {
        log(`stdin 分帧异常：${e.message}`);
        return;
      }
      for (const line of lines) {
        const msg = parseRecord(line, (e, raw) =>
          log(`收到无法解析的消息，已忽略：${String(raw).slice(0, 200)}`),
        );
        if (!msg) continue;
        pending += 1;
        void handleMessage(msg)
          .catch((e) => {
            log(`处理 ${msg?.method} 时异常：${e?.stack || e}`);
            if (msg?.id !== undefined && msg?.id !== null) {
              replyError(msg.id, -32603, `内部错误：${e?.message || e}`);
            }
          })
          .finally(() => {
            pending -= 1;
            maybeShutdown();
          });
      }
    };

    process.stdin.on('data', onData);
    process.stdin.on('end', () => {
      stdinClosed = true;
      if (pending === 0) {
        shutdown('stdin 关闭');
        return;
      }
      log(`stdin 关闭，等待 ${pending} 个在途请求…`);
      graceTimer = setTimeout(() => shutdown('等待在途请求超时（30s）'), 30_000);
      graceTimer.unref?.();
    });
    process.stdin.on('error', (e) => log(`stdin 读取失败：${e.message}`));

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    sweepTimer = setInterval(() => {
      void sessions.sweep().catch((e) => log(`空闲回收失败：${e?.message || e}`));
    }, Math.min(config.idleMs, 60_000));
    sweepTimer.unref?.();

    log(
      `已启动 v${SERVER_VERSION}（pi=${config.bin}${piVersion.version ? ` v${piVersion.version}` : ''}，` +
        `mode=${config.rpcEnabled ? 'rpc' : 'oneshot'}，artifacts=${config.artifactDir}（keep ${config.artifactKeep}），` +
        `maxSessions=${config.maxSessions}，log=${config.logLevel}）`,
    );
  }

  return { start, callTool, handleMessage, sessions, config, shutdown, TOOLS };
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  createServer().start();
}
