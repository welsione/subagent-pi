#!/usr/bin/env node
/**
 * UserPromptSubmit hook：两档干预，都很克制。
 *
 * 1. 用户明确说“让 pi 做 / 交给 pi” → 注入完整委托指引。
 * 2. 没提 pi，但任务形态明显偏大（重构、迁移、多文件、跑测试修绿…）→ 只补一句轻量建议，
 *    决定权留给主模型；纯提问、短任务一律不插话。
 *
 * 输出走 ZCode hook 的严格 schema：{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}。
 * 任何解析失败 / 关闭开关 / 非命中提示都 exit 0 且不输出。
 *
 * 开关（优先级从高到低）：环境变量 > 显式参数 > 插件设置 plugins.options > 默认开。
 *   PI_BRIDGE_DELEGATION_HINT  控制完整指引（对应 userConfig.delegation_hint）
 *   PI_BRIDGE_TASK_SUGGESTION  控制轻量建议（对应 userConfig.task_suggestion）
 */

import { readFileSync } from 'node:fs';
import { parseOverride, readPluginOption, traceHook } from './plugin-options.mjs';

const MAX_INPUT_BYTES = 1024 * 1024;

const DELEGATION_PATTERNS = [
  /让\s*pi\b/i,
  /交给\s*pi\b/i,
  /用\s*pi\b/i,
  /请\s*pi\b/i,
  /派\s*pi\b/i,
  /\bpi\s*(子智能体|来做|去做|来跑|来执行|帮)/i,
  /\bpi_delegate\b/i,
  /\bpi[-\s]?bridge\b/i,
  /subagent-pi/i,
];

const CONTEXT = [
  '本机已装 pi-bridge（MCP）。要“让 pi 做”时，优先用这些工具而不是自己硬扛：',
  '- pi_delegate：委托任务；pi_continue 续接该目录最近会话；pi_status 查运行状态；pi_abort 中止；pi_steer 运行中插话。',
  '- 任务必须自包含：pi 看不到本对话，写清路径、约束、验收标准与期望产物。',
  '- 长任务显式传 timeout_s（≤3600）；长输出用 output_mode="artifact" 或 "summary" 隔离上下文。',
  '- 新目录首次可能被 pi 的项目信任拦住，传 approve=true。',
  '- 如实转述结果：exit 非 0 或 isError 时不要声称成功。',
].join('\n');

/**
 * “够大、值得交给 pi”的结构性信号：只在这些信号出现且没有明确提到 pi 时，
 * 补一句轻量建议，让模型自己决定。宁可少报，纯提问一律不插话。
 */
const LARGE_TASK_PATTERNS = [
  /重构/,
  /迁移/,
  /批量/,
  /全部(改|换|替换|重命名|迁移|重构)/,
  /所有(文件|模块|调用|地方)/,
  /多(个)?文件/,
  /整个(项目|仓库|代码库)/,
  /全仓库/,
  /逐(个)?文件/,
  /跑.{0,6}测试/,
  /测试.{0,8}(修|绿|通过)/,
  /修到.{0,4}绿/,
  /独立(复验|验证|审查)/,
  /审查.{0,6}diff/i,
  /review.{0,12}diff/i,
  /并行/,
];

const QUESTION_START = /^(什么|怎么|为什么|如何|哪|是否|能不能|可以吗|要不要|有没有)/;

const SUGGESTION = [
  '这个任务看起来跨多个文件或需要反复验证。如果确实如此，优先用 pi_delegate 交给本地 pi（它有自己的 read/bash/edit/write 循环，主上下文保持干净）。',
  '- 任务书写清路径、约束、验收标准（pi 看不到本对话）',
  '- 长任务传 timeout_s；长输出用 output_mode="summary" 或 "artifact"',
  '- 单文件小改或纯问答不必委托，直接做',
].join('\n');

function looksLikeLargeTask(prompt) {
  const text = prompt.trim();
  if (text.length < 30) return false;
  if (QUESTION_START.test(text)) return false;
  return LARGE_TASK_PATTERNS.some((re) => re.test(text));
}

/** 轻量建议单独一个开关，便于只关建议、保留“让 pi 做”时的完整指引。 */
function suggestionEnabled(payload) {
  const env = parseOverride(process.env.PI_BRIDGE_TASK_SUGGESTION);
  if (env !== undefined) return env;
  const configured = readPluginOption('task_suggestion', { cwd: payload?.cwd });
  return configured === undefined ? true : Boolean(configured);
}

function emit(context) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context },
    })}\n`,
  );
}

function readStdin() {
  try {
    const raw = readFileSync(0, 'utf8');
    if (!raw || raw.length > MAX_INPUT_BYTES) return '';
    return raw;
  } catch {
    return '';
  }
}

function pickPrompt(payload) {
  const candidates = [
    payload?.prompt,
    payload?.user_prompt,
    payload?.userPrompt,
    payload?.message,
    payload?.text,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
    if (candidate && typeof candidate === 'object' && typeof candidate.text === 'string') {
      return candidate.text;
    }
  }
  return '';
}

/** 开关优先级：环境变量 > 显式参数 > 插件设置（userConfig）> 默认开。 */
function hintEnabled(arg, payload) {
  const env = parseOverride(process.env.PI_BRIDGE_DELEGATION_HINT);
  if (env !== undefined) return env;
  const cli = parseOverride(arg);
  if (cli !== undefined) return cli;
  const configured = readPluginOption('delegation_hint', { cwd: payload?.cwd });
  return configured === undefined ? true : Boolean(configured);
}

function main() {
  const raw = readStdin();
  if (!raw.trim()) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const prompt = pickPrompt(payload);
  const enabled = hintEnabled(process.argv[2], payload);
  if (!enabled) {
    traceHook({ hook: 'UserPromptSubmit', enabled: false, injected: false });
    return;
  }
  if (!prompt) return;

  const wantsPi = DELEGATION_PATTERNS.some((re) => re.test(prompt));
  if (wantsPi) {
    // 已经在用工具名指挥 pi 时不再重复注入
    if (/\bpi_delegate\b/i.test(prompt) && /\b(output_mode|timeout_s|approve)\b/i.test(prompt)) {
      traceHook({ hook: 'UserPromptSubmit', enabled: true, kind: 'hint', injected: false, reason: 'already-instructed' });
      return;
    }
    traceHook({ hook: 'UserPromptSubmit', enabled: true, kind: 'hint', injected: true });
    emit(CONTEXT);
    return;
  }

  // 没提 pi，但任务形态明显适合委托：只补一句建议，决定权留给主模型
  if (suggestionEnabled(payload) && looksLikeLargeTask(prompt)) {
    traceHook({ hook: 'UserPromptSubmit', enabled: true, kind: 'suggestion', injected: true });
    emit(SUGGESTION);
    return;
  }
  traceHook({ hook: 'UserPromptSubmit', enabled: true, injected: false });
}

main();
