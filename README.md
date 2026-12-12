# subagent-pi

把本地 **pi** 编码 agent 接成 ZCode 的「子智能体」。以 **ZCode 插件**形式分发：安装后自动注册 MCP 服务器，并附带 `/pi` 命令、委托技能与两个 hook。

v2 用 **pi RPC 长驻会话**（`pi --mode rpc`）：流式进度、取消、状态查询、会话续接、token 统计；RPC 起不来时自动降级到 `pi -p` 一次性模式。pi 默认模型 `splash/qwen4`（本机 8320 上的 Qwen4-35B-A3B），整条链路本地闭环。

> 架构设计与实现对照见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。  
> 仓库：https://github.com/welsione/subagent-pi（MIT）

## 目录

```
subagent-pi/
├── marketplace.json                  # 插件市场目录（仓库根，GitHub/本地安装都用它）
├── LICENSE
├── plugins/
│   └── pi-bridge/                    # 插件根目录（名字必须与 manifest name 一致）
│       ├── .zcode-plugin/plugin.json # 清单：mcpServers / skills / commands / hooks / userConfig
│       ├── server.mjs                # MCP stdio 服务（零依赖）
│       ├── lib/
│       │   ├── protocol.mjs          # JSONL 分帧（严格 LF，U+2028/U+2029 安全）
│       │   ├── rpc-client.mjs        # pi --mode rpc 进程客户端（命令关联 / 事件 / 崩溃）
│       │   ├── sessions.mjs          # 会话池、亲和键、LRU、空闲回收
│       │   ├── delegate.mjs          # 委托主流程（流式、abort、超时、结果组装）
│       │   ├── legacy.mjs            # pi -p 一次性执行（降级路径）
│       │   ├── output.mjs            # 三档输出、artifact 落盘与分页读取
│       │   └── summarizer.mjs        # 本地 Splash 摘要
│       ├── hooks/
│       │   ├── hooks.json            # UserPromptSubmit（默认开）+ Stop 审查（默认关）
│       │   ├── run-hook.sh           # 找 node 的启动器（GUI 环境 PATH 兜底）
│       │   ├── user-prompt-submit.mjs
│       │   └── stop-review.mjs
│       ├── skills/pi-delegate/SKILL.md
│       ├── commands/pi.md
│       └── test/                     # node:test；fake-pi 夹具 + 真实 pi e2e（opt-in）
├── artifacts/                        # 运行时输出归档（git 忽略）
└── README.md
```

## 安装

### 从 GitHub（推荐）

```bash
git clone https://github.com/welsione/subagent-pi.git
```

1. 打开 **Plugin Marketplace → Add → Add Plugin Marketplace**
2. 粘贴仓库地址或本地克隆目录（仓库根，含 `marketplace.json`）
3. 在 **Personal → subagent-pi → Pi Bridge → Install** 安装
4. **新开一个 ZCode 会话**（插件与 MCP 在会话启动时加载）

### 本地开发

```bash
cd subagent-pi
```

在 **Add Plugin Marketplace** 里粘贴当前仓库根目录，然后安装 `Pi Bridge`。

安装后 MCP 服务器由插件声明自动注册（`${CLAUDE_PLUGIN_ROOT}/server.mjs`），无需手改 config。插件设置里可改：pi 路径、默认模型、默认输出档位、RPC 开关、会话上限、空闲回收、三个 hook 开关（委托指引 / 大任务建议 / Stop 审查）。

> 本版本 ZCode 插件的 `agents` 组件是 **diagnostic-only**（不会执行），所以「包装型子智能体」方案只能手动放到 `~/.zcode/cli/agents/pi.md`，不在本插件内。

## 工具

| 工具 | 说明 |
|---|---|
| `pi_delegate` | 委托任务。必填 `task`；可选 `cwd`、`model`、`thinking`、`session`、`approve`、`timeout_s`、`output_mode`、`tools`、`ui_policy` |
| `pi_continue` | 续接该目录最近的 pi 会话（`-c`） |
| `pi_status` | 查会话状态：模型、是否运行中、当前/排队 run、消息数、token/上下文、空闲时长；`verbose=true` 输出诊断（pi 版本、artifact 策略、日志级别、`_meta` 键） |
| `pi_tasks` | 列出**本进程内**所有 pi 会话的任务快照：运行中的 run、排队 run、空闲会话、PID、模型、tokens/上下文；`format="json"` 返回结构化数据。用于快速盘点“现在有哪些任务在跑”；跨 ZCode 会话需独立监控面板 |
| `pi_abort` | 中止任务。传 `run_id` 只作用于该 run：排队中的直接取消（不动正在跑的任务），运行中的才 abort；不传则中止当前 active run（10s 未停则 SIGKILL 进程组） |
| `pi_steer` | 运行中插话纠偏（当前工具调用结束后、下次模型调用前送达）。传 `run_id` 只作用于指定运行中 run；排队中/已结束的 run 会报错 |
| `pi_read_artifact` | 分页读取 artifact（只允许 artifacts 目录）；`list=true` 按时间倒序列出已有 artifact |

### 会话模型

| `session` | 行为 |
|---|---|
| `affinity`（默认） | 同一 ZCode 会话自动续接同一个长驻 pi 会话，后续委托记得前文 |
| `none` | 临时会话，跑完即关 |
| `continue` | 续接该目录最近的 pi 会话 |
| `<id>` | 显式指定 pi session id |

会话池按 `(cwd, ZCode 会话, tools 白名单)` 分键；全局最多 4 个进程（`PI_BRIDGE_MAX_SESSIONS`），超出按 LRU 淘汰空闲会话，全部在跑时**排队等待**（默认 120s，可配），空闲 30 分钟回收。同一 pi 进程内的 prompt 串行执行。

## 三种输出模式

| 模式 | 返回主上下文 | 适用 |
|---|---|---|
| `full`（默认） | 截断输出（头 24k + 尾 8k） | 短任务 |
| `artifact` | 头/尾 + 路径 | 长输出 |
| `summary` | 本地 qwen4 生成 ≤12 行摘要 + 路径 | 重探索任务 |

artifact 默认写到插件数据目录下的 `artifacts/`（手动配置时回退到 `~/.zcode/pi-bridge/artifacts`），单文件上限 4 MB；每次写入自动清理，保留最新 50 个、最长 7 天（可配）。`pi_read_artifact({list:true})` 可列出目录。

summary 模型会先查 `/v1/models`：配置值是别名（如 `qwen4`）时自动解析成服务端实际 id；查不到则退回配置值。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_BIN` | `/opt/homebrew/bin/pi` | pi 可执行文件 |
| `PI_BRIDGE_RPC` | `1` | `0/false` 强制一次性模式（RPC 灰度/排障开关） |
| `PI_BRIDGE_DEFAULT_MODEL` | 空 | 默认模型；空则用 pi 自己的默认 |
| `PI_BRIDGE_DEFAULT_OUTPUT_MODE` | `full` | 默认输出档位 |
| `PI_BRIDGE_DEFAULT_TIMEOUT_S` | `600` | 默认 timeout_s |
| `PI_BRIDGE_ARTIFACT_DIR` | 插件数据目录 / `~/.zcode/pi-bridge/artifacts` | artifact 目录 |
| `PI_BRIDGE_DEFAULT_TOOLS` | 空 | pi 默认工具白名单（`--tools`），如 `read,bash,edit,write`；空 = 不限制 |
| `PI_BRIDGE_MAX_SESSIONS` | `4` | 最长驻进程数 |
| `PI_BRIDGE_ACQUIRE_TIMEOUT_MS` | `120000` | 池满时排队等空位的最长时间 |
| `PI_BRIDGE_LOG_LEVEL` | `info` | 日志级别：debug / info / warn / error（只写 stderr） |
| `PI_BRIDGE_MAX_LINE_BYTES` | `16777216` | pi RPC 单条记录上限；超过会判协议异常并重启进程 |
| `PI_BRIDGE_TIMEOUT_ABORT_GRACE_MS` | `5000` | 超时后 abort 的等待时间（比普通取消的 10s 更短） |
| `PI_BRIDGE_PROGRESS_FALLBACK` | `1` | 没有 progressToken 时用 `notifications/message` 发 5s 心跳 |
| `PI_BRIDGE_IDLE_MS` / `PI_BRIDGE_IDLE_MINUTES` | `1800000` / `30` | 空闲回收 |
| `PI_BRIDGE_ARTIFACT_KEEP` | `50` | artifact 保留最新 N 个 |
| `PI_BRIDGE_ARTIFACT_MAX_AGE_DAYS` | `7` | artifact 最长保留天数（0 = 不按年龄删） |
| `PI_BRIDGE_UI_POLICY` | `deny` | pi 扩展对话框策略：`deny`（自动拒绝）、`ignore`（不回应）或 `allow`（confirm→true / select→第一个选项；`input`/`editor` 仍拒绝）。也可按次传 `ui_policy` |
| `SPLASH_BASE_URL` | `http://127.0.0.1:8320/v1` | summary 端点 |
| `SPLASH_SUMMARY_MODEL` | `qwen4` | summary 模型 |
| `PI_BRIDGE_SUMMARY_TIMEOUT_MS` | `120000` | 摘要超时 |
| `PI_BRIDGE_STOP_REVIEW` | 关 | Stop 审查开：`1/true` |
| `PI_BRIDGE_DATA_DIR` | 插件数据目录 | hook 开关/计数文件目录 |
| `PI_BRIDGE_DELEGATION_HINT` | 开 | `0/false` 关闭全部委托提示注入 |
| `PI_BRIDGE_TASK_SUGGESTION` | 开 | `0/false` 只关“大任务补一句建议”，保留明确提 pi 时的完整指引 |

## Hooks

| Hook | 默认 | 行为 |
|---|---|---|
| `UserPromptSubmit` | 开 | 命中「让 pi 做 / 交给 pi / 用 pi」时注入完整委托指引；**没提 pi 但任务形态明显偏大**（重构、迁移、批量替换、多文件、跑测试修到绿、独立复验、并行）时，只补一句“可考虑 pi_delegate”的轻量建议 |
| `Stop` | 关 | 回合结束时若 git 有未提交改动，让 pi（`--tools read`，60s 超时）审查 diff；有问题返回 `decision: block` 让 ZCode 继续修。每会话×每仓库最多 3 次、`stop_hook_active` 防循环；仓库定位兼容 `cwd` / `workspace_path` / `CLAUDE_PROJECT_DIR` |

开关：插件设置 `delegation_hint` / `task_suggestion` / `stop_review`（hook 直接读 ZCode 的 `plugins.options`，因为 hook 参数里 `${user_config.*}` 不会被展开）；也可用环境变量或文件：

```bash
node plugins/pi-bridge/hooks/stop-review.mjs --enable   # 写入插件数据目录
node plugins/pi-bridge/hooks/stop-review.mjs --status
node plugins/pi-bridge/hooks/stop-review.mjs --disable
```

hook 每次执行都会在插件数据目录追加一行轨迹（便于真机核对开关，stdout 只属于 hook 协议不能拿来调试）：

```bash
tail -n 5 ~/.zcode/cli/plugins/data/pi-bridge@inline/hook-trace.jsonl
# {"hook":"Stop","enabled":true,"source":"settings",...}
# {"hook":"UserPromptSubmit","enabled":true,"kind":"hint","injected":true,...}
```

`PI_BRIDGE_HOOK_TRACE=0` 可关闭轨迹；只保留最近 200 行。

### 自动委托的三层

ZCode 没有“路由层”，委托是主模型的判断，不是确定性调度。三层从强到弱：

1. **`~/.zcode/AGENTS.md` 策略**（常驻上下文）：≥3 文件重构/迁移、跑测试修绿、独立复验、可并行子任务 → 优先 `pi_delegate`；单文件小改与纯问答不委托。
2. **技能描述**（按需加载）：`pi-delegate` 的 `description` 覆盖重构、迁移、复验、并行等场景。
3. **Hook 建议**（每轮判断）：只在结构性信号出现时补一句，可用 `PI_BRIDGE_TASK_SUGGESTION=0` 关掉。

小任务不委托是刻意的：pi 看不到当前对话，主模型写任务书的开销往往超过直接做。

## 保活与取消

- 流式 progress 节流 500ms；工具开始/结束、轮次完成、settle 时强制上报。ZCode 会把它显示在**消息流的工具调用卡片**上（进度条 + 文本；没有 `total` 时进度条为不确定态、不显示百分比），不是状态栏；底部只有 turn 级“工作中 X 分 X 秒”。
- 每 10 秒心跳（一次性模式），配合 `timeoutMs: 900000`，长任务不会被默认超时掐断。
- 客户端取消 → 向 pi 发 `abort` → 等 `agent_settled` 最多 10s → 超时 SIGKILL 整个进程组。
- RPC 进程崩溃：拒绝在途命令并如实返回错误（不静默重跑任务）；下一次调用自动重新拉起，pi 会话可续接。
- 输出超过 4 MB 截断并标记；stderr 只保留尾部。

## 测试

```bash
cd plugins/pi-bridge
npm run test:unit   # 109 个用例，fake-pi 夹具，不依赖模型
npm run test:e2e    # 真实 pi + 本地 qwen4（PI_BRIDGE_E2E=1）
```

- 单元：JSONL 分帧（CRLF / U+2028 / 跨 chunk 多字节 / 超长行）、命令关联、超时、崩溃、对话框自动拒绝、会话池 LRU/空闲/串行、artifact 沙箱（含符号链接逃逸）、三档输出、hook 协议。
- e2e：简单委托、会话续接、abort + 流式状态、MCP 服务重启后续接、artifact 分页、一次性模式。

## 手动冒烟

```bash
printf '%s\n' \
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
'{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
'{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"pi_delegate","arguments":{"task":"用 bash 运行 echo hi，并原样输出","cwd":"/tmp","session":"none"},"_meta":{"session_id":"smoke"}}}' \
| /opt/homebrew/bin/node <仓库根目录>/plugins/pi-bridge/server.mjs
```

## 手动回退配置

不想装插件时，可直接写入 `~/.zcode/cli/config.json`：

```json
{
  "mcp": {
    "servers": {
      "pi-bridge": {
        "type": "stdio",
        "command": "/opt/homebrew/bin/node",
        "args": ["<仓库根目录>/plugins/pi-bridge/server.mjs"],
        "env": {
          "DO_NOT_TRACK": "1",
          "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        },
        "timeoutMs": 900000
      }
    }
  }
}
```

插件安装后可删除该手动条目，避免与插件注册的同名工具重复。

## 备注

- 平台：**macOS / Linux**（依赖 POSIX shell、负 pid 进程组回收）。Windows 未支持。node 与 pi 的路径可在插件设置里改（`node_bin` / `pi_bin`），hooks 会自动在 PATH 与 Homebrew 路径里找 node。
- 启动时会跑一次 `pi --version` 并记录；与测试基线（1.8 / 1.10）不一致时只告警，不阻止运行。`pi_status({verbose:true})` 可看到版本、路径与本次 `_meta` 键。
- **插件更新后需要新开一个 ZCode 会话**：MCP server 进程在会话启动时拉起，旧会话仍跑旧代码。

- pi 以当前用户权限直接改文件；`tools` 白名单只在启动新 RPC 进程时生效，不同白名单会落在不同会话。
- 新目录首次使用若被 pi 的项目信任拦住，传 `approve: true`。
- pi 扩展的交互式对话框默认自动拒绝（结果里会标注次数），避免长驻进程卡住；需要放行时改 `PI_BRIDGE_UI_POLICY` 前请先评估风险。
- 方案 A（`~/.zcode/cli/agents/pi.md` 包装型子智能体）与方案 B 不互斥；本插件只实现 B。

## License

MIT © welsione
