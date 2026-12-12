import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS_DIR = fileURLToPath(new URL('../hooks/', import.meta.url));
const USER_PROMPT = join(HOOKS_DIR, 'user-prompt-submit.mjs');
const STOP_REVIEW = join(HOOKS_DIR, 'stop-review.mjs');
const RUN_HOOK = join(HOOKS_DIR, 'run-hook.sh');
const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));

// 默认 HOME 指向空目录：避免测试受本机 ~/.zcode 里真实插件设置影响
const EMPTY_HOME = mkdtempSync(join(tmpdir(), 'pibr-home-empty-'));
process.on('exit', () => {
  try {
    rmSync(EMPTY_HOME, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function runHook(script, { input = '', args = [], env = {} } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], {
    input,
    env: { ...process.env, HOME: EMPTY_HOME, ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

function gitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'pibr-hook-git-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

test('UserPromptSubmit：命中“让 pi 做”时注入委托指引', () => {
  const res = runHook(USER_PROMPT, {
    input: JSON.stringify({ session_id: 's1', prompt: '让 pi 重构一下 auth 模块，顺便补测试' }),
  });
  assert.equal(res.code, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /pi_delegate/);
  assert.match(out.hookSpecificOutput.additionalContext, /自包含/);
});

test('UserPromptSubmit：普通提示词完全静默', () => {
  const res = runHook(USER_PROMPT, {
    input: JSON.stringify({ session_id: 's1', prompt: '把 utils 里的快排改成迭代版' }),
  });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '');
});

test('UserPromptSubmit：大任务没提 pi 时补一句委托建议', () => {
  const prompt =
    '帮我重构一下这个项目里所有模块的错误处理，跨多个文件，改完跑测试并修到绿';
  const res = runHook(USER_PROMPT, {
    input: JSON.stringify({ session_id: 's1', prompt }),
  });
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /pi_delegate/);
  assert.match(out.hookSpecificOutput.additionalContext, /不必委托/);
});

test('UserPromptSubmit：提问句不插话', () => {
  const res = runHook(USER_PROMPT, {
    input: JSON.stringify({
      prompt: '为什么要重构所有模块的错误处理，跨多个文件跑测试值得吗？',
    }),
  });
  assert.equal(res.stdout, '');
});

test('UserPromptSubmit：建议可单独关闭，完整指引不受影响', () => {
  const large = '帮我重构这个项目所有模块的错误处理，跨多个文件，改完跑测试修到绿';
  const suggestOff = runHook(USER_PROMPT, {
    input: JSON.stringify({ prompt: large }),
    env: { PI_BRIDGE_TASK_SUGGESTION: '0' },
  });
  assert.equal(suggestOff.stdout, '');

  const explicit = runHook(USER_PROMPT, {
    input: JSON.stringify({ prompt: '让 pi 重构所有模块的错误处理，跑测试修到绿' }),
    env: { PI_BRIDGE_TASK_SUGGESTION: '0' },
  });
  assert.match(explicit.stdout, /hookSpecificOutput/);
});

test('UserPromptSubmit：插件设置可单独关闭轻量建议', () => {
  const home = mkdtempSync(join(tmpdir(), 'pibr-home-'));
  try {
    writeHomeConfig(home, { task_suggestion: false });
    const large = '把整个项目里的 lodash 全部替换成 lodash-es，逐文件改并跑测试';
    const suggestOff = runHook(USER_PROMPT, {
      input: JSON.stringify({ prompt: large }),
      env: { HOME: home },
    });
    assert.equal(suggestOff.stdout, '');

    // 明确提 pi 时，完整指引不受 task_suggestion 影响
    const explicit = runHook(USER_PROMPT, {
      input: JSON.stringify({ prompt: '让 pi 把整个项目迁移到 ESM' }),
      env: { HOME: home },
    });
    assert.match(explicit.stdout, /hookSpecificOutput/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('UserPromptSubmit：开关关闭 / 输入损坏都不输出', () => {
  const off = runHook(USER_PROMPT, {
    input: JSON.stringify({ prompt: '交给 pi 去做' }),
    args: ['false'],
  });
  assert.equal(off.stdout, '');

  const broken = runHook(USER_PROMPT, { input: 'not json' });
  assert.equal(broken.code, 0);
  assert.equal(broken.stdout, '');
});

function writeHomeConfig(home, options) {
  mkdirSync(join(home, '.zcode', 'cli'), { recursive: true });
  writeFileSync(
    join(home, '.zcode', 'cli', 'config.json'),
    JSON.stringify({ plugins: { options: { 'pi-bridge@test-market': options } } }),
    'utf8',
  );
}

test('UserPromptSubmit：插件设置关闭后不再注入（ZCode 不会展开 hook 里的 user_config）', () => {
  const home = mkdtempSync(join(tmpdir(), 'pibr-home-'));
  try {
    writeHomeConfig(home, { delegation_hint: false });
    const res = runHook(USER_PROMPT, {
      input: JSON.stringify({ prompt: '让 pi 重构一下 auth 模块' }),
      // 真实 ZCode 会把未展开的模板原样传入
      args: ['${user_config.delegation_hint}'],
      env: { HOME: home },
    });
    assert.equal(res.code, 0);
    assert.equal(res.stdout, '');

    // 显式参数优先级更高：true 覆盖设置里的 false
    const forced = runHook(USER_PROMPT, {
      input: JSON.stringify({ prompt: '让 pi 重构一下 auth 模块' }),
      args: ['true'],
      env: { HOME: home },
    });
    assert.match(forced.stdout, /hookSpecificOutput/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Stop：插件设置启用后即使 hook 参数是字面量模板也会运行', () => {
  const repo = gitRepo();
  const home = mkdtempSync(join(tmpdir(), 'pibr-home-'));
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  try {
    writeFileSync(join(repo, 'a.txt'), 'hello\nchanged\n');
    writeHomeConfig(home, { stop_review: true });
    const res = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo }),
      args: ['${user_config.stop_review}'],
      env: {
        HOME: home,
        PI_BIN: FAKE_PI,
        PI_BRIDGE_DATA_DIR: data,
        FAKE_PI_ONESHOT_TEXT: '{"ok":false,"issues":[{"file":"a.txt","issue":"设置生效"}]}',
      },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).decision, 'block');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test('Stop：显式 false 覆盖插件设置，--status 报告来源', () => {
  const repo = gitRepo();
  const home = mkdtempSync(join(tmpdir(), 'pibr-home-'));
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  try {
    writeFileSync(join(repo, 'a.txt'), 'hello\nchanged\n');
    writeHomeConfig(home, { stop_review: true });
    const res = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo }),
      args: ['false'],
      env: {
        HOME: home,
        PI_BIN: FAKE_PI,
        PI_BRIDGE_DATA_DIR: data,
        PI_BRIDGE_STOP_REVIEW: 'false',
        FAKE_PI_ONESHOT_TEXT: '{"ok":false,"issues":[{"file":"a.txt","issue":"不该出现"}]}',
      },
    });
    assert.equal(res.stdout, '');

    const status = runHook(STOP_REVIEW, { args: ['--status'], env: { HOME: home, PI_BRIDGE_DATA_DIR: data } });
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.source, 'settings');
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.setting, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test('Stop：--enable/--status/--disable 维护开关文件', () => {
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  const home = mkdtempSync(join(tmpdir(), 'pibr-home-'));
  const env = { PI_BRIDGE_DATA_DIR: data, HOME: home };
  try {
    const initial = runHook(STOP_REVIEW, { args: ['--status'], env });
    const initialStatus = JSON.parse(initial.stdout);
    assert.equal(initialStatus.enabled, false);
    assert.equal(initialStatus.source, 'file');

    runHook(STOP_REVIEW, { args: ['--enable'], env });
    const enabled = runHook(STOP_REVIEW, { args: ['--status'], env });
    assert.equal(JSON.parse(enabled.stdout).enabled, true);

    runHook(STOP_REVIEW, { args: ['--disable'], env });
    const disabled = runHook(STOP_REVIEW, { args: ['--status'], env });
    assert.equal(JSON.parse(disabled.stdout).enabled, false);
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('Stop：有未提交改动且 pi 报问题 → decision=block', () => {
  const repo = gitRepo();
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  try {
    writeFileSync(join(repo, 'a.txt'), 'hello\nchanged\n');
    const res = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo }),
      args: ['true'],
      env: {
        PI_BIN: FAKE_PI,
        PI_BRIDGE_DATA_DIR: data,
        FAKE_PI_ONESHOT_TEXT: JSON.stringify({
          ok: false,
          issues: [{ file: 'a.txt', issue: '改动没有测试', severity: 'medium' }],
        }),
      },
    });
    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /a\.txt: 改动没有测试/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test('Stop：pi 认为没问题时静默放行', () => {
  const repo = gitRepo();
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  try {
    writeFileSync(join(repo, 'a.txt'), 'hello\nfine\n');
    const res = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo }),
      args: ['true'],
      env: {
        PI_BIN: FAKE_PI,
        PI_BRIDGE_DATA_DIR: data,
        FAKE_PI_ONESHOT_TEXT: '{"ok":true,"issues":[]}',
      },
    });
    assert.equal(res.code, 0);
    assert.equal(res.stdout, '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test('Stop：轮次按仓库独立计数，换仓库仍有配额', () => {
  const repoA = gitRepo();
  const repoB = gitRepo();
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  const env = {
    PI_BIN: FAKE_PI,
    PI_BRIDGE_DATA_DIR: data,
    FAKE_PI_ONESHOT_TEXT: '{"ok":false,"issues":[{"file":"a.txt","issue":"x"}]}',
  };
  try {
    writeFileSync(join(repoA, 'a.txt'), 'hello\nA\n');
    writeFileSync(join(repoB, 'a.txt'), 'hello\nB\n');
    const runIn = (repo) =>
      runHook(STOP_REVIEW, {
        input: JSON.stringify({ session_id: 's1', cwd: repo }),
        args: ['true'],
        env,
      });

    for (let i = 0; i < 3; i += 1) assert.equal(JSON.parse(runIn(repoA).stdout).decision, 'block');
    assert.equal(runIn(repoA).stdout, ''); // A 已用完 3 轮
    assert.equal(JSON.parse(runIn(repoB).stdout).decision, 'block'); // B 仍有配额
  } finally {
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test('Stop：payload 只有 workspace_path 也能定位仓库', () => {
  const repo = gitRepo();
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  try {
    writeFileSync(join(repo, 'a.txt'), 'hello\nchanged\n');
    const res = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', workspace_path: repo }),
      args: ['true'],
      env: {
        PI_BIN: FAKE_PI,
        PI_BRIDGE_DATA_DIR: data,
        FAKE_PI_ONESHOT_TEXT: '{"ok":false,"issues":[{"file":"a.txt","issue":"workspace_path 生效"}]}',
      },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).decision, 'block');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test('Stop：clean 仓库、stop_hook_active、超出轮次都不跑', () => {
  const repo = gitRepo();
  const data = mkdtempSync(join(tmpdir(), 'pibr-hook-data-'));
  const env = {
    PI_BIN: FAKE_PI,
    PI_BRIDGE_DATA_DIR: data,
    FAKE_PI_ONESHOT_TEXT: '{"ok":false,"issues":[{"file":"a.txt","issue":"x"}]}',
  };
  try {
    // clean 仓库
    const clean = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo }),
      args: ['true'],
      env,
    });
    assert.equal(clean.stdout, '');

    writeFileSync(join(repo, 'a.txt'), 'hello\ndirty\n');

    // stop_hook_active 防循环
    const active = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo, stop_hook_active: true }),
      args: ['true'],
      env,
    });
    assert.equal(active.stdout, '');

    // 3 轮后不再触发
    for (let i = 0; i < 3; i += 1) {
      const res = runHook(STOP_REVIEW, {
        input: JSON.stringify({ session_id: 's1', cwd: repo }),
        args: ['true'],
        env,
      });
      assert.equal(JSON.parse(res.stdout).decision, 'block');
    }
    const fourth = runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo }),
      args: ['true'],
      env,
    });
    assert.equal(fourth.stdout, '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test('run-hook.sh：可执行位无关，能转发参数与 stdin', () => {
  const res = spawnSync(
    '/bin/sh',
    [RUN_HOOK, 'user-prompt-submit.mjs', 'true'],
    {
      input: JSON.stringify({ prompt: '用 pi 跑一遍测试' }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: fileURLToPath(new URL('..', import.meta.url)) },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /hookSpecificOutput/);
});

test('hook trace：记录开关与注入决策，便于真机核对', () => {
  const data = mkdtempSync(join(tmpdir(), 'pibr-trace-'));
  const repo = gitRepo();
  try {
    runHook(USER_PROMPT, {
      input: JSON.stringify({ prompt: '让 pi 做点小活' }),
      env: { PI_BRIDGE_DATA_DIR: data },
    });
    runHook(STOP_REVIEW, {
      input: JSON.stringify({ session_id: 's1', cwd: repo }),
      args: ['false'],
      env: { PI_BRIDGE_DATA_DIR: data },
    });

    const lines = readFileSync(join(data, 'hook-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const promptTrace = lines.find((entry) => entry.hook === 'UserPromptSubmit');
    const stopTrace = lines.find((entry) => entry.hook === 'Stop');
    assert.equal(promptTrace.enabled, true);
    assert.equal(promptTrace.injected, true);
    assert.equal(stopTrace.enabled, false);
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
