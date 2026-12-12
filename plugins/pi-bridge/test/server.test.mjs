import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FAKE_PI_PATH, McpClient, startToolCall } from './helpers/mcp-client.mjs';

const META = { session_id: 'test-session', workspace_path: '/tmp' };

function makeClient(env = {}) {
  const artifacts = mkdtempSync(join(tmpdir(), 'pibr-artifacts-'));
  const client = new McpClient({
    env: { PI_BIN: FAKE_PI_PATH, PI_BRIDGE_ARTIFACT_DIR: artifacts, ...env },
  });
  return { client, artifacts, cleanup: () => rmSync(artifacts, { recursive: true, force: true }) };
}

test('initialize / tools/list：暴露 v2 六个工具', async () => {
  const { client, cleanup } = makeClient();
  try {
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, 'pi-bridge');
    assert.equal(init.serverInfo.version, '0.5.0');
    const list = await client.request('tools/list');
    assert.deepEqual(
      list.tools.map((t) => t.name).sort(),
      ['pi_abort', 'pi_continue', 'pi_delegate', 'pi_read_artifact', 'pi_status', 'pi_steer', 'pi_tasks'],
    );
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_delegate：RPC 模式跑完返回 exit=0 与输出、工具与统计', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_TOOL: '1' });
  try {
    await client.initialize();
    const res = await client.tool('pi_delegate', { task: '做个测试', session: 'none' }, META);
    const text = res.content[0].text;
    assert.equal(res.isError, undefined);
    assert.match(text, /^\[pi\] exit=0 mode=rpc/);
    assert.match(text, /fake-ok: 做个测试/);
    assert.match(text, /tools: bash×1/);
    assert.match(text, /tokens: in 10 \/ out 5/);
    assert.match(text, /- bash: echo fake \(ok 3ms\)/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('会话亲和：同会话续接，pi_status 可见', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const first = await client.tool('pi_delegate', { task: '第一步' }, META);
    assert.match(first.content[0].text, /session: zc-[0-9a-f]{12}/);

    const status = await client.tool('pi_status', {}, META);
    assert.match(status.content[0].text, /^\[pi-status] running/);
    assert.match(status.content[0].text, /model: fake\/model（fake）/);
    assert.match(status.content[0].text, /pool: 1\/4/);

    const second = await client.tool('pi_delegate', { task: '第二步' }, META);
    assert.match(second.content[0].text, /session: zc-[0-9a-f]{12}/);
    // 没有第二个 "启动 pi RPC" 日志，说明复用了进程
    const starts = client.stderr.split('启动 pi RPC').length - 1;
    assert.equal(starts, 1);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('临时会话（session=none）也能被 status/abort 找到', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '5000' });
  try {
    await client.initialize();
    const running = client.tool('pi_delegate', { task: '临时任务', session: 'none' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const status = await client.tool('pi_status', {}, META);
    assert.match(status.content[0].text, /^\[pi-status] running/);
    assert.match(status.content[0].text, /\(ephemeral\)/);

    const abort = await client.tool('pi_abort', {}, META);
    assert.match(abort.content[0].text, /已发送 abort/);

    const result = await running;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /ABORTED/);
    // 池里没有泄漏
    assert.equal(client.stderr.includes('启动 pi RPC'), true);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('取消排队中的委托不会误杀正在跑的任务', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '1500' });
  try {
    await client.initialize();
    const first = startToolCall(client, 'pi_delegate', { task: '第一个任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const second = startToolCall(client, 'pi_delegate', { task: '第二个任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));
    client.cancel(second.id);

    const secondResult = await second.promise;
    assert.equal(secondResult.isError, true);
    assert.match(secondResult.content[0].text, /任务开始前被取消/);

    const firstResult = await first.promise;
    assert.equal(firstResult.isError, undefined, firstResult.content[0].text);
    assert.match(firstResult.content[0].text, /fake-ok: 第一个任务/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('_meta 兼容 com.zcode/request-context 里的 session_id', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const nested = { 'com.zcode/request-context': { session_id: 'nested-sess' } };
    const first = await client.tool('pi_delegate', { task: '嵌套 meta' }, nested);
    assert.match(first.content[0].text, /session: zc-[0-9a-f]{12}/);

    const status = await client.tool('pi_status', {}, nested);
    assert.match(status.content[0].text, /^\[pi-status] running/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_delegate：结果带 run id', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const res = await client.tool('pi_delegate', { task: '带 run id', session: 'none' }, META);
    assert.match(res.content[0].text, /^run: run-[0-9a-f]{6}$/m);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_abort：指定排队中的 run_id 只取消它，不影响正在跑的任务', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '2000' });
  try {
    await client.initialize();
    const first = startToolCall(client, 'pi_delegate', { task: '正在跑的任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const second = startToolCall(client, 'pi_delegate', { task: '排队的任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const status = await client.tool('pi_status', {}, META);
    const queuedId = status.content[0].text.match(/queued: (run-[0-9a-f]{6})/)?.[1];
    assert.ok(queuedId, status.content[0].text);

    const abort = await client.tool('pi_abort', { run_id: queuedId }, META);
    assert.match(abort.content[0].text, /已取消排队中的 run-/);

    const secondResult = await second.promise;
    assert.equal(secondResult.isError, true);
    assert.match(secondResult.content[0].text, /任务开始前被取消/);

    const firstResult = await first.promise;
    assert.equal(firstResult.isError, undefined, firstResult.content[0].text);
    assert.match(firstResult.content[0].text, /fake-ok: 正在跑的任务/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_abort：指定运行中的 run_id 会中止它，并回报是哪个 run', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '3000' });
  try {
    await client.initialize();
    const running = startToolCall(client, 'pi_delegate', { task: '要被中止的任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const status = await client.tool('pi_status', {}, META);
    const activeId = status.content[0].text.match(/run: (run-[0-9a-f]{6})/)?.[1];
    assert.ok(activeId, status.content[0].text);

    const abort = await client.tool('pi_abort', { run_id: activeId }, META);
    assert.match(abort.content[0].text, new RegExp(`run: ${activeId}`));

    const result = await running.promise;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /ABORTED/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_abort：未知 run_id 明确报错', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    await client.tool('pi_delegate', { task: '建会话' }, META); // affinity：跑完仍保留会话
    const res = await client.tool('pi_abort', { run_id: 'run-ffffff' }, META);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /没有 run/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_status：没有活跃会话时给出 idle 说明', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const res = await client.tool('pi_status', {}, META);
    assert.match(res.content[0].text, /^\[pi-status] idle/);
    assert.match(res.content[0].text, /pool: 0\/4/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_abort：空闲会话明确返回没有任务', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const res = await client.tool('pi_abort', {}, META);
    assert.match(res.content[0].text, /没有活跃的 pi 会话/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_steer：运行中插话返回 queued', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '1500' });
  try {
    await client.initialize();
    const running = client.tool('pi_delegate', { task: '慢任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const steer = await client.tool('pi_steer', { task: '换个做法' }, META);
    assert.match(steer.content[0].text, /disposition=queued/);
    const result = await running;
    assert.equal(result.isError, undefined);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_steer：run_id 只能指向运行中的 run', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '1500' });
  try {
    await client.initialize();
    const running = startToolCall(client, 'pi_delegate', { task: '正在跑的任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const status = await client.tool('pi_status', {}, META);
    const activeId = status.content[0].text.match(/run: (run-[0-9a-f]{6})/)?.[1];
    assert.ok(activeId, status.content[0].text);

    const okSteer = await client.tool('pi_steer', { task: '改方向', run_id: activeId }, META);
    assert.equal(okSteer.isError, undefined);
    assert.match(okSteer.content[0].text, new RegExp(activeId));

    // 排队中的 run 不能 steer
    const second = startToolCall(client, 'pi_delegate', { task: '排队的任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const status2 = await client.tool('pi_status', {}, META);
    const queuedId = status2.content[0].text.match(/queued: (run-[0-9a-f]{6})/)?.[1];
    assert.ok(queuedId, status2.content[0].text);
    const badSteer = await client.tool('pi_steer', { task: 'x', run_id: queuedId }, META);
    assert.equal(badSteer.isError, true);
    assert.match(badSteer.content[0].text, /只有运行中的 run/);

    // 结束 active，避免测试拖长
    await client.tool('pi_abort', { run_id: activeId }, META);
    await running.promise;
    await second.promise;
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_status verbose：输出诊断信息（版本 / 路径 / 日志级别 / meta）', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const res = await client.tool('pi_status', { verbose: true }, META);
    const text = res.content[0].text;
    assert.match(text, /^\[pi-status] idle/);
    assert.match(text, /pi-version: /);
    assert.match(text, /artifacts: .*keep 50/);
    assert.match(text, /log-level: info/);
    assert.match(text, /meta: session_id,workspace_path/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_tasks：列出运行中/排队任务，JSON 可解析，并能按 run 清理', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '2000' });
  try {
    await client.initialize();
    const first = startToolCall(client, 'pi_delegate', { task: '第一个任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const second = startToolCall(client, 'pi_delegate', { task: '排队的任务' }, META);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const text = await client.tool('pi_tasks', {}, META);
    const body = text.content[0].text;
    assert.match(body, /^\[pi-tasks] sessions=1 running=1 queued=1/m);
    assert.match(body, /第一个任务/);
    assert.match(body, /排队的任务/);

    const json = await client.tool('pi_tasks', { format: 'json' }, META);
    const data = JSON.parse(json.content[0].text);
    assert.equal(data.counts.running, 1);
    assert.equal(data.counts.queued, 1);
    assert.equal(data.sessions.length, 1);
    const activeId = data.sessions[0].active.runId;
    const queuedId = data.sessions[0].queued[0].runId;
    assert.ok(activeId && queuedId);

    const cancelQueued = await client.tool('pi_abort', { run_id: queuedId }, META);
    assert.match(cancelQueued.content[0].text, /已取消排队/);
    await client.tool('pi_abort', { run_id: activeId }, META);
    await first.promise;
    const secondResult = await second.promise;
    assert.match(secondResult.content[0].text, /任务开始前被取消/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_tasks：include_idle=false 与 cwd 过滤', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    await client.tool('pi_delegate', { task: '留下一个空闲会话' }, META);

    const idleHidden = await client.tool('pi_tasks', { include_idle: false }, META);
    assert.match(idleHidden.content[0].text, /^\[pi-tasks] sessions=0/m);

    const all = await client.tool('pi_tasks', {}, META);
    assert.match(all.content[0].text, /^\[pi-tasks] sessions=1/m);

    // 用一个确定存在、且与 /tmp 不同的目录（跨平台）
    const filtered = await client.tool('pi_tasks', { cwd: '/' }, META);
    assert.match(filtered.content[0].text, /^\[pi-tasks] sessions=0/m);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_read_artifact：list=true 列出 artifacts', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const run = await client.tool(
      'pi_delegate',
      { task: '列表测试', session: 'none', output_mode: 'artifact' },
      META,
    );
    assert.equal(run.isError, undefined, run.content[0].text);

    const list = await client.tool('pi_read_artifact', { list: true });
    assert.equal(list.isError, undefined, list.content[0].text);
    assert.match(list.content[0].text, /^\[artifacts]/);
    assert.match(list.content[0].text, /pi-\d{14}-[0-9a-f]{6}\.log/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('ui_policy=allow：对话框自动确认，结果有标注', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'ui-dialog' });
  try {
    await client.initialize();
    const res = await client.tool('pi_delegate', { task: '需要确认的任务', ui_policy: 'allow' }, META);
    const text = res.content[0].text;
    assert.equal(res.isError, undefined, text);
    assert.match(text, /dialog-confirmed/);
    assert.match(text, /已自动确认/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('默认工具白名单：PI_BRIDGE_DEFAULT_TOOLS 进入启动参数，args.tools 可覆盖', async () => {
  const argvFile = join(tmpdir(), `pibr-argv-${process.pid}-${Date.now()}.json`);
  const { client, cleanup } = makeClient({
    PI_BRIDGE_DEFAULT_TOOLS: 'read,bash',
    FAKE_PI_ARGV_FILE: argvFile,
  });
  try {
    await client.initialize();
    await client.tool('pi_delegate', { task: '默认工具', session: 'none' }, META);
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    const toolsIndex = argv.indexOf('--tools');
    assert.ok(toolsIndex >= 0, argv.join(' '));
    assert.equal(argv[toolsIndex + 1], 'read,bash');

    await client.tool('pi_delegate', { task: '覆盖工具', session: 'none', tools: 'read' }, META);
    const argv2 = JSON.parse(readFileSync(argvFile, 'utf8'));
    const idx2 = argv2.indexOf('--tools');
    assert.equal(argv2[idx2 + 1], 'read');
  } finally {
    await client.stop();
    rmSync(argvFile, { force: true });
    cleanup();
  }
});

test('取消：notifications/cancelled 触发 abort，结果是 ABORTED', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '5000' });
  try {
    await client.initialize();
    const { id, promise } = startToolCall(client, 'pi_delegate', { task: '很慢的任务', timeout_s: 60 }, META);
    await new Promise((resolve) => setTimeout(resolve, 300));
    client.cancel(id);
    const res = await promise;
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /ABORTED/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('进度：带 progressToken 时持续上报且序号递增', async () => {
  const { client, cleanup } = makeClient({
    FAKE_PI_TOOL: '1',
    FAKE_PI_STREAM_CHUNKS: '4',
  });
  try {
    await client.initialize();
    await client.tool('pi_delegate', { task: '流式', session: 'none' }, {
      ...META,
      progressToken: 'tok-1',
    });
    assert.ok(client.progress.length >= 3, `预期多条 progress，实际 ${client.progress.length}`);
    assert.ok(client.progress.every((p, i) => i === 0 || p.progress === client.progress[i - 1].progress + 1));
    assert.ok(client.progress.some((p) => /正在 bash/.test(p.message)));
    assert.ok(client.progress.some((p) => /任务完成/.test(p.message)));
    assert.equal(client.logs.length, 0, '有 token 时不应退回 logging 通知');
  } finally {
    await client.stop();
    cleanup();
  }
});

test('进度兜底：没有 progressToken 时用 notifications/message 发心跳', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_TOOL: '1' });
  try {
    await client.initialize();
    await client.tool('pi_delegate', { task: '无 token', session: 'none' }, META);
    assert.ok(client.logs.length >= 1, '预期至少一条 logging 心跳');
    assert.equal(client.logs[0].logger, 'pi-bridge');
    assert.ok(
      client.logs.some((entry) => /pi 输出中|正在 bash|任务完成/.test(String(entry.data))),
      JSON.stringify(client.logs),
    );
  } finally {
    await client.stop();
    cleanup();
  }
});

test('超时：exit=124，且用较短的 abort 宽限（不拖到 timeout+10s）', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_FLAVOR: 'slow', FAKE_PI_SLOW_MS: '10000' });
  try {
    await client.initialize();
    const started = Date.now();
    const res = await client.tool('pi_delegate', { task: '会超时的任务', timeout_s: 5 }, META);
    const elapsed = Date.now() - started;
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /exit=124 mode=rpc .*TIMEOUT/);
    assert.ok(elapsed < 8500, `超时路径耗时 ${elapsed}ms，应接近 timeout_s 而不是 +10s`);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('summary 模式：摘要端点不可用时回退 head/tail 并标注', async () => {
  const { client, cleanup } = makeClient({
    SPLASH_BASE_URL: 'http://127.0.0.1:1/v1',
    PI_BRIDGE_SUMMARY_TIMEOUT_MS: '300',
  });
  try {
    await client.initialize();
    const res = await client.tool(
      'pi_delegate',
      { task: '摘要回退', session: 'none', output_mode: 'summary' },
      META,
    );
    assert.equal(res.isError, undefined, res.content[0].text);
    assert.match(res.content[0].text, /摘要失败/);
    assert.match(res.content[0].text, /--- head ---/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('artifact 保留策略：PI_BRIDGE_ARTIFACT_KEEP 生效', async () => {
  const { client, artifacts, cleanup } = makeClient({ PI_BRIDGE_ARTIFACT_KEEP: '2' });
  try {
    await client.initialize();
    for (let i = 0; i < 4; i += 1) {
      const res = await client.tool(
        'pi_delegate',
        { task: `artifact ${i}`, session: 'none', output_mode: 'artifact' },
        META,
      );
      assert.equal(res.isError, undefined, res.content[0].text);
    }
    const files = readdirSync(artifacts).filter((name) => name.startsWith('pi-'));
    assert.ok(files.length <= 2, `保留 ${files.length} 个：${files.join(', ')}`);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('pi_read_artifact：只能读 artifacts 目录', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    const res = await client.tool('pi_read_artifact', { path: '/etc/passwd' });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /只允许读取/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('未知工具返回 -32602', async () => {
  const { client, cleanup } = makeClient();
  try {
    await client.initialize();
    await assert.rejects(client.tool('nope_tool', {}), /未知工具/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('RPC 启动失败自动降级 pi -p，并在结果里标注', async () => {
  const { client, cleanup } = makeClient({ FAKE_PI_RPC_FAIL: '1' });
  try {
    await client.initialize();
    const res = await client.tool('pi_delegate', { task: '降级测试' }, META);
    const text = res.content[0].text;
    assert.match(text, /mode=oneshot/);
    assert.match(text, /note: RPC 启动失败，已降级 pi -p/);
    assert.match(text, /fake-oneshot-ok/);
  } finally {
    await client.stop();
    cleanup();
  }
});

test('PI_BRIDGE_RPC=0：直接走一次性模式', async () => {
  const { client, cleanup } = makeClient({ PI_BRIDGE_RPC: '0' });
  try {
    await client.initialize();
    const res = await client.tool('pi_delegate', { task: '一次性' }, META);
    assert.match(res.content[0].text, /mode=oneshot/);
    assert.doesNotMatch(res.content[0].text, /降级/);
  } finally {
    await client.stop();
    cleanup();
  }
});
