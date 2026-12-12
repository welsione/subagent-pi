/**
 * summary 模式：调用本地 Splash（OpenAI 兼容端点）把长输出压成要点。
 * 失败不致命——上层会退回 artifact 的 head/tail。
 *
 * 模型名解析：`SPLASH_SUMMARY_MODEL` 可能是别名（如 qwen4）或完整 id。
 * 先查 `/v1/models`：精确命中用精确的；否则唯一子串命中用那个；都不中退回配置值。
 * 结果缓存 5 分钟，避免每次摘要都多一次请求。
 */

export const DEFAULT_BASE_URL = 'http://127.0.0.1:8320/v1';
export const DEFAULT_MODEL = 'qwen4';
export const DEFAULT_TIMEOUT_MS = 120_000;
const MODEL_CACHE_MS = 5 * 60 * 1000;

const SYSTEM_PROMPT =
  '你是命令行 agent 的输出摘要器。把输入压缩成不超过 12 行要点：完成了什么、改了哪些文件、关键命令与结果、错误或风险。只输出摘要正文。';

/** baseUrl -> { at, models: string[] } */
const modelCache = new Map();

export function summarizerConfigFromEnv(env = process.env) {
  return {
    baseUrl: (env.SPLASH_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    model: env.SPLASH_SUMMARY_MODEL || DEFAULT_MODEL,
    timeoutMs: Number(env.PI_BRIDGE_SUMMARY_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
  };
}

/** 测试用：清空模型缓存。 */
export function clearModelCache() {
  modelCache.clear();
}

export function pickAvailableModel(models, wanted) {
  const w = String(wanted || '').trim();
  if (!Array.isArray(models) || models.length === 0) return w || null;
  if (!w) return models[0];
  if (models.includes(w)) return w;
  const loose = models.filter((id) => typeof id === 'string' && id.includes(w));
  if (loose.length === 1) return loose[0];
  return w;
}

async function resolveModel({ baseUrl, model, fetchImpl, signal }) {
  const cached = modelCache.get(baseUrl);
  if (cached && Date.now() - cached.at < MODEL_CACHE_MS) {
    return pickAvailableModel(cached.models, model);
  }
  try {
    const res = await fetchImpl(`${baseUrl}/models`, { signal });
    if (!res.ok) return model;
    const data = await res.json();
    const models = Array.isArray(data?.data)
      ? data.data.map((item) => item?.id).filter((id) => typeof id === 'string')
      : [];
    modelCache.set(baseUrl, { at: Date.now(), models });
    return pickAvailableModel(models, model);
  } catch {
    return model;
  }
}

/**
 * @param {string} text
 * @param {{baseUrl?: string, model?: string, timeoutMs?: number, fetchImpl?: typeof fetch}} [config]
 * @returns {Promise<string>}
 */
export async function summarizeText(text, config = {}) {
  const baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl || globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const model = await resolveModel({
      baseUrl,
      model: config.model || DEFAULT_MODEL,
      fetchImpl,
      signal: controller.signal,
    });

    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: String(text || '').slice(0, 200_000) },
        ],
        max_tokens: 1500,
        temperature: 0.2,
        reasoning_effort: 'none',
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // 只要正文：content 为空说明 max_tokens 全被 reasoning 吃掉，此时宁可退回 head/tail
    const out = (data?.choices?.[0]?.message?.content || '').trim();
    if (!out) throw new Error('空摘要');
    return out;
  } finally {
    clearTimeout(timer);
  }
}
