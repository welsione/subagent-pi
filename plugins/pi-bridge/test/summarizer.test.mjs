import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearModelCache,
  pickAvailableModel,
  summarizerConfigFromEnv,
  summarizeText,
} from '../lib/summarizer.mjs';

function mockFetch({ models = [], chat = { content: ' 摘要正文 ' }, modelsStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.endsWith('/models')) {
      return {
        ok: modelsStatus === 200,
        status: modelsStatus,
        json: async () => ({ data: models.map((id) => ({ id })) }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: chat.content } }] }),
    };
  };
  return { fetchImpl, calls };
}

test('pickAvailableModel：精确 / 唯一子串 / 不命中保留原值 / 空列表', () => {
  assert.equal(pickAvailableModel(['qwen4', 'other'], 'qwen4'), 'qwen4');
  assert.equal(pickAvailableModel(['vendor/qwen4-large'], 'qwen4'), 'vendor/qwen4-large');
  assert.equal(pickAvailableModel(['a', 'b'], 'nope'), 'nope');
  assert.equal(pickAvailableModel([], 'qwen4'), 'qwen4');
  assert.equal(pickAvailableModel(['first', 'second'], ''), 'first');
});

test('summarizeText：先查 /models，用唯一子串命中的完整 id', async () => {
  clearModelCache();
  const { fetchImpl, calls } = mockFetch({ models: ['vendor/qwen4-large', 'other'] });
  const out = await summarizeText('长输出', {
    baseUrl: 'http://127.0.0.1:8320/v1',
    model: 'qwen4',
    fetchImpl,
  });
  assert.equal(out, '摘要正文');
  assert.equal(calls[0].url, 'http://127.0.0.1:8320/v1/models');
  const chat = calls.find((call) => call.url.endsWith('/chat/completions'));
  assert.equal(chat.body.model, 'vendor/qwen4-large');
  assert.equal(chat.body.reasoning_effort, 'none');
});

test('summarizeText：精确命中时保持配置值；/models 失败则回退配置值', async () => {
  clearModelCache();
  const exact = mockFetch({ models: ['qwen4', 'other'] });
  await summarizeText('x', { baseUrl: 'http://a/v1', model: 'qwen4', fetchImpl: exact.fetchImpl });
  assert.equal(exact.calls.find((c) => c.url.endsWith('/chat/completions')).body.model, 'qwen4');

  clearModelCache();
  const broken = mockFetch({ modelsStatus: 500 });
  await summarizeText('x', { baseUrl: 'http://b/v1', model: 'alias-model', fetchImpl: broken.fetchImpl });
  assert.equal(
    broken.calls.find((c) => c.url.endsWith('/chat/completions')).body.model,
    'alias-model',
  );
});

test('summarizeText：空正文抛错（让上层回退 head/tail）', async () => {
  clearModelCache();
  const { fetchImpl } = mockFetch({ models: ['m'], chat: { content: '   ' } });
  await assert.rejects(
    summarizeText('x', { baseUrl: 'http://c/v1', model: 'm', fetchImpl }),
    /空摘要/,
  );
});

test('summarizerConfigFromEnv：默认值与覆盖', () => {
  const defaults = summarizerConfigFromEnv({});
  assert.equal(defaults.baseUrl, 'http://127.0.0.1:8320/v1');
  assert.equal(defaults.model, 'qwen4');
  assert.equal(defaults.timeoutMs, 120_000);

  const custom = summarizerConfigFromEnv({
    SPLASH_BASE_URL: 'http://127.0.0.1:9000/v1/',
    SPLASH_SUMMARY_MODEL: 'vendor/model',
    PI_BRIDGE_SUMMARY_TIMEOUT_MS: '5000',
  });
  assert.equal(custom.baseUrl, 'http://127.0.0.1:9000/v1');
  assert.equal(custom.model, 'vendor/model');
  assert.equal(custom.timeoutMs, 5000);
});
