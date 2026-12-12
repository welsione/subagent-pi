# pi-bridge 架构设计

> 状态：**v2 已实现**（2026-12-12）。Phase 1–3 完成并有测试覆盖；v1 `pi -p` 保留为降级路径。
> 更新：2026-12-12
> 项目：本仓库（`subagent-pi`）
> 实现对照与偏差见 [§12 as-built](#12-as-built实现对照)。

---

## 1. 背景与约束

### 1.1 宿主：ZCode Desktop

| 约束 | 事实 | 影响 |
|---|---|---|
| 原生子智能体 | 只支持内置 LLM agent（`general-purpose` / `Explore`），从 `agents/*.md` 加载 | 外部 CLI agent 无法作为原生 subagent |
| ACP | ZCode 无 ACP 客户端实现（bundle 中零命中） | `pi-acp` 等社区适配器不可直接使用 |
| 插件组件 | `mcpServers` / `skills` / `commands` / `hooks` / `userConfig` 可运行；`agents` / `lspServers` / `outputStyles` / `channels` / `settings` 仅诊断 | pi 只能通过 MCP + 命令/技能/钩子接入 |
| MCP 超时 | 默认 30s；server 配置支持 `timeoutMs`；支持 `notifications/progress` 且 `resetTimeoutOnProgress=true` | 长任务需 progress 心跳 + 大 `timeoutMs` |
| Hooks | 7 个事件；支持 `additionalContext` 注入；`Stop` 可请求继续（最多 3 次）；插件 hook 自动启用 | 可做事件级联动 |

### 1.2 被集成方：pi CLI 1.8.0（本机已升级到 1.10.0，e2e 在 1.10 上复测通过）

- 默认模型 `splash/qwen4`（本地 Splash `127.0.0.1:8320`），整条链路本地闭环。
- 程序化接口：
  - `pi -p`：一次性执行，当前 v1 使用。
  - `pi --mode json`：一次性事件流。
  - `pi --mode rpc`：**长驻双向 JSONL**，本设计目标。
  - TypeScript SDK：进程内嵌入，暂不采用。
- RPC 协议要点：
  - 严格 LF 分帧；不能使用 Node `readline`（会在 U+2028/U+2029 处误切）。
  - 命令带可选 `id`，响应回传同 `id`；事件无 `id`。
  - 命令：`prompt` / `steer` / `follow_up` / `abort` / `get_state` / `get_messages` / `set_model` / `set_thinking_level` / `compact` / `get_session_stats` / `switch_session` / `fork` / `get_commands` 等。
  - 事件：`message_update`（含 `text_delta`）、`tool_execution_start/update/end`、`bash_execution_update`、`agent_settled` 等。
  - 官方导出 `RpcClient`，但桥选择自行实现分帧以保持零依赖。

### 1.3 运行环境

- Mac Studio，M5 Max（18 核），128 GB 统一内存。
- Splash 1.8.0 服务 `qwen4`（1M 上下文，nvfp4 KV）。
- ZCode Desktop + 本插件；pi 通过 Homebrew 安装。

---

## 2. 目标与非目标

### 目标

| 编号 | 目标 |
|---|---|
| G1 | 协议层最深：pi 长驻 RPC，支持流式输出、取消、状态查询 |
| G2 | 事件层最紧：ZCode 回合与 pi 自动联动（可开关） |
| G3 | 上下文可控：`full` / `artifact` / `summary` 三档隔离 |
| G4 | 会话可续：ZCode 会话 ↔ pi 会话自动亲和 |
| G5 | 一键安装：ZCode 插件打包，不手改配置 |

### 非目标

| 编号 | 非目标 |
|---|---|
| N1 | 不做 ACP 客户端（ZCode 不支持） |
| N2 | 不做多后端编排（ZCode/OpenCode/Pi 统一调度） |
| N3 | 不替代 ZCode 原生子智能体 |
| N4 | 不把 pi 的模型调用代理到 ZCode 侧 |

---

## 3. 方案选型

| 方案 | 描述 | 结论 |
|---|---|---|
| A. 薄 MCP 桥（`pi -p`） | 一次性进程委托 | 保留为降级路径 |
| **B. RPC MCP 桥（`pi --mode rpc`）** | 长驻会话 + 流式事件 | **核心** |
| C. coder-mcp-bridge | 多后端调度平台（Python + SQLite 租约） | 只借鉴，不采纳为核心 |
| D. agent-cast | 技能式调用其他 CLI | 可选零开发替代 |
| E. Hooks | 事件注入 / Stop 验收 | 事件层补充 |

**决策理由**

- 选 B：ZCode 原生支持 MCP，pi 官方 RPC 正是为"进程外集成/IDE/自定义客户端"设计；能力覆盖流式、取消、会话、统计。
- 不选 C 作为核心：它是为 Codex 编排 ZCode/OpenCode/Pi 设计的通用平台，引入 Python 运行时、SQLite 租约、多后端状态机，对单机单用户场景过重（0.5.0-dev）。
- 借鉴 C 的三点：Pi 走 JSONL RPC、会话生命周期状态机、权限投影。
- 保留 A：RPC 启动失败或协议不兼容时自动降级，保证可用性。

---

## 4. 总体架构

```
┌─────────────────────────── ZCode Desktop ───────────────────────────┐
│                                                                     │
│  Agent Loop ──► MCP 工具 ──┐        Hooks ──► 脚本 ──┐               │
│      │                     │        (Stop/UserPrompt)│               │
│      │                     ▼                          ▼               │
│      │            ┌──────────────────┐      ┌──────────────────┐     │
│      │            │  pi-bridge v2    │      │  hook 脚本       │     │
│      │            │  (Node, stdio)   │      │  (verify/route)  │     │
│      │            └────────┬─────────┘      └────────┬─────────┘     │
│      │                     │ RPC JSONL               │ CLI 调用      │
└──────┼─────────────────────┼─────────────────────────┼───────────────┘
       │                     ▼                         ▼
       │            ┌──────────────────────────────────────────┐
       │            │  pi --mode rpc（每会话一个长驻进程）       │
       │            │  prompt / steer / abort / get_state      │
       │            │  message_update / tool_execution_*       │
       │            └──────────────────┬───────────────────────┘
       │                               │
       ▼                               ▼
  artifacts/ 归档              splash/qwen4（本地 8320）
```

### 组件

| 组件 | 职责 |
|---|---|
| MCP Server | stdio JSON-RPC；工具注册、进度通知、取消处理 |
| RPC Session Manager | 进程池、命令关联、事件分发、LRU/空闲回收、崩溃重启 |
| Output Manager | 三档输出、artifact 落盘与分页读取、截断标记 |
| Summarizer | `summary` 模式调用本地 Splash 生成要点 |
| Hook Scripts | `UserPromptSubmit` 路由提示；`Stop` 验收（可选） |
| Plugin Package | `plugin.json` + `hooks.json` + `userConfig` + skills/commands |

---

## 5. 关键设计

### 5.1 进程与会话模型

- 键：`(workspace, zcode_session_id)`；`zcode_session_id` 取自 MCP `_meta.session_id`。
- 每个键对应一个长驻 `pi --mode rpc` 进程；pi session id 稳定映射为 `zc-<hash>`。
- 全局最多 4 个进程，LRU 淘汰；空闲 30 分钟回收。
- 显式 `session` 参数可覆盖自动亲和（`none` / `continue` / 指定 id）。
- 启动参数沿用 CLI：`--no-session` 或 `--session-id`、`--model`、`--thinking`、`--tools` 等。

### 5.2 事件映射

| pi 事件 | ZCode 可见形式 |
|---|---|
| `message_update` / `text_delta` | MCP progress（节流 500ms 或 200 字符） |
| `tool_execution_start/update` | progress（"正在读 src/x.ts"） |
| `bash_execution_update` | progress（命令与输出摘要） |
| `agent_settled` | 结束信号，组装最终结果 |
| `get_session_stats` 响应 | 返回 token / 成本 / 上下文占用 |

### 5.3 取消语义

1. 收到 MCP `notifications/cancelled`。
2. 向 pi 发 `abort` 命令。
3. 等待 `agent_settled`，最多 10s。
4. 超时则 SIGKILL 整个进程组（`detached: true` + `process.kill(-pid)`）。

### 5.4 上下文隔离

| 模式 | 返回主上下文 | 适用 |
|---|---|---|
| `full` | 截断输出（头 24k + 尾 8k） | 短任务 |
| `artifact` | 头 3k + 尾 1.5k + 路径 | 长输出 |
| `summary` | 本地 qwen4 生成 ≤12 行摘要 + 路径 | 重探索任务 |

- artifact 目录：`${CLAUDE_PLUGIN_DATA}/artifacts` 或 `~/.zcode/pi-bridge/artifacts`（避免插件更新清空）。
- 超过 4MB 显式标记截断；UTF-8 用 Buffer 拼接，不按 chunk 解码。
- `pi_read_artifact` 使用 `realpathSync` 校验，只允许 artifacts 目录。

### 5.5 会话亲和

- 同一 ZCode 会话的多次委托自动续接同一 pi 会话，无需手动传 `session`。
- 并发 ZCode 会话互不串扰（不同 `zcode_session_id` → 不同进程）。
- 进程回收后重新启动时用 `--session-id` 恢复 pi 会话。

### 5.6 Hook 事件层

| Hook | 默认 | 行为 |
|---|---|---|
| `UserPromptSubmit` | 开 | 命中"让 pi 做 / 交给 pi"时注入完整委托指引；未提 pi 但任务形态偏大（重构 / 迁移 / 批量 / 多文件 / 跑测试修绿 / 独立复验 / 并行）时补一句轻量建议，决定权仍在主模型 |
| `Stop` | 关 | git 有改动时跑 `pi -p --tools read` 审查 diff；有问题返回 continuation（最多 3 轮）；60s 超时 |

- 插件 hook 自动启用 runner；开关优先级：环境变量 > 显式参数 > 插件设置（`plugins.options`）> 开关文件 > 默认值。
- 注意：ZCode 只在 MCP 的 command/args/env 里展开 `${user_config.*}`，hook 参数里不会展开；因此 hook 自己读 `plugins.options[<pluginId>]`（`hooks/plugin-options.mjs`）。
- "自动委托"是三层概率性机制，不是路由层：`AGENTS.md` 策略（最强）> 技能描述 > hook 建议；小任务刻意不委托（任务书开销 > 收益）。
- `Stop` 必须防循环：只在 git 脏、未达上限、且本次未由 hook 触发时运行。

### 5.7 安全与权限

- cwd 默认限定 ZCode 工作区；显式 `cwd` 可覆盖。
- 按任务传 `--tools` 白名单（如审查只给 `read,bash`）。
- 新目录首次使用需 `approve: true`（pi 项目信任）。
- artifact 读取白名单 + realpath；进程组整体回收，避免孤儿进程。

### 5.8 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PI_BIN` | `/opt/homebrew/bin/pi` | pi 可执行文件 |
| `PI_BRIDGE_RPC` | `1` | 见 §12.2：v2 已转正为默认，`0` 是灰度/排障开关 |
| `PI_BRIDGE_ARTIFACT_DIR` | plugin data / `~/.zcode/pi-bridge/artifacts` | 归档目录 |
| `SPLASH_BASE_URL` | `http://127.0.0.1:8320/v1` | 摘要端点 |
| `SPLASH_SUMMARY_MODEL` | `qwen4` | 摘要模型 |
| `PI_BRIDGE_SUMMARY_TIMEOUT_MS` | `120000` | 摘要超时 |
| `PI_BRIDGE_MAX_SESSIONS` | `4` | 最大长驻进程数 |
| `PI_BRIDGE_ACQUIRE_TIMEOUT_MS` | `120000` | 池满时排队等空位的上限 |
| `PI_BRIDGE_DEFAULT_TOOLS` | 空 | 默认 `--tools` 白名单（空 = 不限制） |
| `PI_BRIDGE_LOG_LEVEL` | `info` | debug / info / warn / error（只写 stderr） |
| `PI_BRIDGE_MAX_LINE_BYTES` | `16777216` | RPC 单条记录上限 |
| `PI_BRIDGE_TIMEOUT_ABORT_GRACE_MS` | `5000` | 超时后 abort 的等待时间 |
| `PI_BRIDGE_PROGRESS_FALLBACK` | `1` | 无 progressToken 时用 logging 通知发心跳 |
| `PI_BRIDGE_ARTIFACT_KEEP` | `50` | artifact 保留最新 N 个 |
| `PI_BRIDGE_ARTIFACT_MAX_AGE_DAYS` | `7` | artifact 最长保留天数（0 = 不按年龄删） |
| `PI_BRIDGE_IDLE_MS` / `PI_BRIDGE_IDLE_MINUTES` | `1800000` / `30` | 空闲回收 |
| `PI_BRIDGE_UI_POLICY` | `deny` | 扩展对话框策略（`deny` / `ignore` / `allow`） |

插件 `userConfig` 暴露：`node_bin`、`pi_bin`、`default_model`、`output_mode`、`default_tools`、`rpc`、`max_sessions`、`idle_minutes`、`log_level`、`delegation_hint`、`task_suggestion`、`stop_review`。MCP 字段经 `${user_config.*}` 注入环境变量；hook 参数不展开该占位符，hook 直接读 `plugins.options`。

### 5.9 失败与降级

| 故障 | 处理 |
|---|---|
| RPC 启动失败 / 协议不兼容 | 自动降级 `-p` 模式，日志记录 |
| RPC 进程崩溃 | 重启一次；失败则本次降级 `-p` |
| provider 错误 | 通过 pi 事件返回，工具结果 `isError` |
| MCP 超时 | progress 心跳 + `timeoutMs: 900000` |
| artifact 写失败 | 回退 `full` 模式并在结果中说明 |

---

## 6. 接口设计

### 6.1 MCP 工具（v2）

| 工具 | 参数 | 返回 |
|---|---|---|
| `pi_delegate` | `task`、`cwd`、`model`、`thinking`、`session`、`approve`、`timeout_s`、`output_mode`、`tools`、`ui_policy` | 最终输出 / artifact 指针 / 摘要 + 统计 + run id |
| `pi_continue` | 同上（session 固定 continue） | 同上 |
| `pi_status` | `cwd`、`session`、`verbose` | `get_state` + `get_session_stats`；verbose 附带版本/路径/日志级别/`_meta` 键 |
| `pi_tasks` | `cwd`、`include_idle`、`format` | 本进程内全部会话的任务快照（active/queued/空闲、PID、模型、tokens） |
| `pi_abort` | `cwd`、`session`、`run_id`（可选） | 中止结果；带 `run_id` 时排队中的 run 只标记取消，不会误伤正在跑的任务 |
| `pi_steer` | `task`、`cwd`、`session`、`run_id`（可选） | 运行中插话；带 run_id 时必须是运行中的 run |
| `pi_read_artifact` | `path`、`offset`、`limit`、`list` | 分页内容；`list=true` 时列出目录 |

### 6.2 时序：带流式进度的委托

```
ZCode          pi-bridge            pi RPC
  │  pi_delegate  │                    │
  ├──────────────►│ prompt             │
  │               ├───────────────────►│
  │  progress     │◄── message_update ─┤
  │◄──────────────┤    (text_delta)    │
  │  progress     │◄── tool_execution ─┤
  │◄──────────────┤                    │
  │               │◄── agent_settled ──┤
  │  result       │ get_session_stats  │
  │◄──────────────┤                    │
```

### 6.3 时序：取消

```
ZCode → pi-bridge: notifications/cancelled
pi-bridge → pi: abort
pi → pi-bridge: response(abort) + agent_settled
pi-bridge → ZCode: 取消确认（或 10s 后 SIGKILL）
```

---

## 7. 测试策略

### 单元测试

- JSONL 分帧：跨 chunk、CRLF、U+2028/U+2029、超长行。
- 命令关联：乱序响应、并发命令、超时。
- 进程管理：启动失败、崩溃重启、LRU 淘汰、空闲回收。
- artifact：截断标记、realpath 白名单、分页边界。

### 端到端测试

| 用例 | 期望 |
|---|---|
| 简单任务 | 返回文本，exit 0 |
| 工具执行 | pi 创建文件，结果包含路径 |
| 取消 | abort 生效，无孤儿进程 |
| 长任务 | progress 持续，不超时 |
| 会话续接 | 第二次调用记住第一次内容 |
| 并发两会话 | 互不串扰 |
| RPC 崩溃 | 启动失败降级 `-p`；运行中崩溃如实报错、不静默重跑（见 §12.2） |
| summary/artifact | 摘要/指针正确，文件可读 |

---

## 8. 实施路线

| 阶段 | 内容 | 退出标准 | 状态 |
|---|---|---|---|
| Phase 1 | RPC 核心（分帧、关联、进程池、事件分发） | 单元测试通过 | ✅ 完成（`lib/protocol.mjs`、`lib/rpc-client.mjs`、`lib/sessions.mjs`，29 个用例） |
| Phase 2 | MCP 工具面 v2（流式、取消、状态、亲和） | e2e 全绿，`PI_BRIDGE_RPC=1` 灰度 | ✅ 完成（`lib/delegate.mjs`、`server.mjs`，单元 + 真实 pi e2e 全绿） |
| Phase 3 | Hooks + 插件 userConfig + 文档 | 插件安装可用，hook 可开关 | ✅ 完成（`hooks/`、`plugin.json.userConfig`、README/SKILL/ARCHITECTURE） |
| Phase 4 | Workflow 模板 / coder-mcp-bridge 评估（按需） | 多阶段任务可编排 | ⏸ 未启动（非目标 N2，按需再评估） |

### 8.1 测试证据（2026-12-12）

| 套件 | 覆盖 | 结果 |
|---|---|---|
| `test/protocol.test.mjs` | LF/CRLF、U+2028/U+2029、跨 chunk UTF-8、超长行 | 8/8 |
| `test/rpc-client.test.mjs` | 握手、乱序关联、命令失败、超时、崩溃、对话框自动拒绝、坏行恢复 | 9/9 |
| `test/sessions.test.mjs` | 亲和键、tools 进键、复用、LRU、池满排队/超时、空闲回收、ephemeral、runs 注册表、串行 | 14/14 |
| `test/output.test.mjs` | 截断、落盘分页、realpath 沙箱（含符号链接逃逸）、artifact 保留策略、目录列表 | 11/11 |
| `test/delegate.test.mjs` | tracker（独立模块）、模型解析、一次性参数、降级执行、超时、artifact | 11/11 |
| `test/summarizer.test.mjs` | 模型别名解析、缓存/回退、空正文、配置 | 5/5 |
| `test/pi-version.test.mjs` | 版本解析、真实可执行探测、基线告警 | 3/3 |
| `test/server.test.mjs` | MCP 协议、七个工具、pi_tasks、亲和/嵌套 meta、run 级 abort/steer、排队、ui_policy、默认工具、progress 兜底、超时、摘要回退、verbose、artifact 列表、保留策略、降级 | 30/30 |
| `test/hooks.test.mjs` | 委托提示注入/静默、大任务轻量建议、三层开关、Stop block/放行/防循环、按仓库计数、cwd 兼容、hook trace | 18/18 |
| `test/e2e.test.mjs`（opt-in） | 真实 pi：委托、续接、abort+status、服务重启后续接、artifact、一次性 | 6/6 |

合计：单元 109 个用例 + e2e 6 个用例，全部通过。


---

## 9. 风险与对策

| 风险 | 对策 |
|---|---|
| pi RPC 协议随版本漂移 | 启动 `pi --version` 探测（基线 1.8 / 1.10）；`get_state` 握手；失败降级 |
| ZCode 与 pi 抢同一个 qwen4 | pi 默认本地；机械任务传 `model` 换便宜模型 |
| ZCode MCP 超时 | progress 心跳 + `timeoutMs: 900000` |
| pi 以用户权限改文件 | `--tools` 白名单；cwd 限定工作区 |
| Stop hook 拖慢每轮 | 默认关、git 脏才跑、60s 超时、最多 3 轮 |
| 插件更新清空缓存 | artifact 放 plugin data 或用户目录 |
| 多会话并发过高 | `PI_BRIDGE_MAX_SESSIONS` 上限 + LRU |

---

## 10. 开放问题

1. ~~ZCode MCP progress 在 UI 中的展示形态需实测~~ **已确认（2026-12-12）**：显示在消息流的工具调用卡片（tool row）上，不是状态栏；见 §12.5。
2. `Stop` hook 对每轮延迟的实际影响，需要基准数据后决定默认值。
3. 多会话并发时本地 qwen4 的排队策略（Splash `max-concurrent-requests=6`）。
4. 是否在 Phase 4 引入 coder-mcp-bridge 作为可选编排后端。

---

## 11. 参考

- pi RPC 文档：`@earendil-works/pi-coding-agent/docs/rpc.md`、`rpc-commands.md`
- pi 包内示例：`examples/rpc-client.ts`
- ZCode Subagents 文档：https://zcode.z.ai/en/docs/subagents
- coder-mcp-bridge：https://github.com/Deslord319/coder-mcp-bridge
- agent-cast：https://github.com/KKKKhazix/khazix-skills/tree/main/agent-cast
- agent-state-stack：https://github.com/rui08984-dot/agent-state-stack

---

## 12. as-built（实现对照）

### 12.1 代码布局

| 设计组件 | 实现文件 | 说明 |
|---|---|---|
| MCP Server | `server.mjs` | MCP stdio、工具面、progress、取消注册、空闲回收定时器、优雅关闭 |
| RPC Session Manager | `lib/sessions.mjs` | 池、亲和键、LRU、池满排队、空闲回收、串行队列、runs 注册表 |
| RPC Client | `lib/rpc-client.mjs` | 分帧、命令 id 关联、事件、对话框策略、崩溃拒绝、进程组回收 |
| Output Manager | `lib/output.mjs` + `lib/format.mjs` | 三档输出、artifact 落盘/保留/列表、分页读取与 realpath 白名单 |
| Summarizer | `lib/summarizer.mjs` | Splash `/chat/completions`，失败回退 head/tail |
| 事件解析 | `lib/tracker.mjs` | 文本/工具/重试/压缩事件 → 可读状态与 progress 消息 |
| 观测 | `lib/logger.mjs` + `lib/pi-version.mjs` | 分级 stderr 日志；`pi --version` 基线探测 |
| 降级路径 | `lib/legacy.mjs` + `lib/delegate.mjs` | `pi -p`，Buffer 拼接、4 MB 截断、进程组 SIGKILL |
| Hook Scripts | `hooks/*` | UserPromptSubmit 注入、Stop 审查（含开关文件与轮次计数） |
| Plugin Package | `.zcode-plugin/plugin.json` | mcpServers + skills + commands + hooks + userConfig |

### 12.2 与设计的偏差（有意）

| 设计 | 实现 | 原因 |
|---|---|---|
| `PI_BRIDGE_RPC=1` 才启用 v2 | **默认启用**，`PI_BRIDGE_RPC=0` 强制 v1 | Phase 2 退出标准已满足（单元 + e2e 全绿）；默认即 v2 才符合 G1/G4，开关保留为排障手段 |
| 默认 `session: none`（v1 语义） | 默认 `session: affinity` | §5.5 要求“无需手动传 session 即自动续接”；`none` 仍可显式选择 |
| RPC 崩溃“重启一次”后继续 | 崩溃即如实返回错误；下次调用重新拉起 | 任务执行中途无法无损续跑，静默重跑可能重复改文件；如实失败更安全 |
| RPC 启动失败降级 `-p` | 同 | 仅对“起不来/握手失败”降级；池满、参数错误等原样上报 |
| 扩展 UI 未定义 | 对话框默认 `deny`（confirm=false / 其余 cancelled），fire-and-forget 忽略 | 避免长驻进程卡在无人回答的对话框；结果里标注拒绝次数 |
| Stop hook 默认关 | 同；开关 = userConfig / env / `--enable` 文件 | 遵循 §5.6 与 §9 风险表 |
| `PI_BRIDGE_IDLE_MS` | 同时接受 `PI_BRIDGE_IDLE_MINUTES` | 插件 userConfig 用分钟更友好 |
| abort 只能会话级 | 增加 `run_id`：排队中的 run 只取消、运行中的才 abort；结果与 `pi_status` 都回传 run id | 并行委托时避免“想停 B 却杀了 A” |
| artifact 只落盘不清理 | `writeArtifact` 后按「最新 50 个 + 7 天」清理 | 防止长期运行堆积 4 MB 文件 |
| hook 开关靠 `${user_config.*}` 传参 | **hook 脚本自己读 `plugins.options`**；参数/环境/文件只作覆盖 | 实测 ZCode bundle：MCP 字段走 `yA`（支持 `user_config.`），hook 字段走 `vTe`（只展开 `CLAUDE_*/ZCODE_*`），字面量会让开关静默失效 |
| 池满直接报错 | 先淘汰空闲；全部在跑时**排队等待**（默认 120s，超过才报错） | 并发委托不该因为 4 个进程都在跑就失败 |
| 默认工具不限制 | 新增 `PI_BRIDGE_DEFAULT_TOOLS` / `default_tools`（默认空 = 不改变现状） | 默认不收紧以保持兼容；需要最小权限时可在设置里改成 `read,bash,edit,write` |
| 扩展对话框只有全局开关 | 支持 `deny/ignore/allow` 三档，且可按次传 `ui_policy` | 依赖确认的扩展不必全局放开；`allow` 只自动确认 confirm/select |
| 超时要等满 abort 宽限 | 超时路径用 `PI_BRIDGE_TIMEOUT_ABORT_GRACE_MS`（默认 5s） | 最坏返回时间从 `timeout+10s` 降到 `timeout+5s` |
| summary 依赖配置的模型名 | 先查 `/v1/models` 解析别名（缓存 5 分钟），失败回退配置值 | Splash 实际 id 可能是 `vendor/qwen4-…`，别名不保证一致 |
| 无 progressToken 无反馈 | 退回 `notifications/message`，5s 心跳 | 客户端未注册 onProgress 时长任务仍可见 |
| 无 pi 版本探测 | 启动跑 `pi --version`，与 1.8 / 1.10 不一致只告警；`pi_status verbose` 展示 | 协议漂移从“运行时神秘失败”变成启动提示 |
| Stop 轮次按会话计 | 键改为 `sessionId::repoRoot`，每仓库独立 3 轮 | 一个会话里换仓库不应耗尽配额 |
| 硬编码 node 路径 | `userConfig.node_bin` 注入 MCP command；hook 启动器按 PATH 兜底 | 非 Homebrew 环境可改 |

### 12.3 关键实现细节

- **`_meta` 契约（已核对 ZCode bundle）**：`tool call` 的 `_meta` 由 `Sqa(trace,…)` 生成，顶层含 `session_id`、`root_session_id`、`workspace_path`、`workspace_identity`、`turn_id`；透传字段名与 server 读取一致。`progressToken` 只在客户端注册了 `onProgress` 时才注入，因此进度反馈是“有则用、无则降级为无通知”。
- **分帧**：`LineSplitter` 只用 `"\n"` 切分，剥一个 `"\r"`；`StringDecoder` 处理跨 chunk UTF-8；单条记录 16 MB 上限；坏行只上报不中断。
- **命令关联**：`rpc-<seq>` 字符串 id，`Map` 挂起；响应乱序、并发、超时（`RpcTimeoutError`）都有用例。
- **run 注册表**：每次委托生成 `run-<6hex>` 并在会话内登记（`queued` / `running`）；`pi_status` 回传 active/queued，结果头部带 `run:`。`pi_abort` 带 `run_id` 时：排队中的只置取消位（不碰 pi），运行中的才发 abort，避免并行委托下“想停 B 却杀了 A”。
- **就绪判定**：`start()` 内发 `get_state`，成功才算就绪；失败关闭进程并抛 `RpcProcessError(fatal)`。
- **模型切换**：`get_available_models` → 精确 id / `provider/id` / 唯一模糊匹配 → `set_model {provider, modelId}`；歧义或未知时列出可用 id。
- **进度**：文本 delta 累计 + 500ms 节流；工具开始/结束、轮次完成、settle、重试、压缩强制上报；`progress` 序号单调递增。
- **取消**：MCP `notifications/cancelled` → `abort`；`waitForOutcome` 在 settle/timeout/cancel 三者间竞速；abort 后 10s 未 settle → SIGKILL 进程组。
- **一次性模式**：`affinity` 会被解析成确定的 `zc-<hash>` 会话 id，避免写出 `--session-id affinity`。
- **artifact 沙箱**：`realpathSync` 后做目录前缀校验；符号链接指向外部同样被拒；`listArtifacts` 只列同前缀 `pi-*.log`。
- **超时与取消**：超时用 5s 宽限、客户端取消用 10s 宽限；两者都先 `abort`，未 settle 再 SIGKILL 进程组。
- **摘要模型**：`/v1/models` 解析 + 5 分钟缓存；`content` 为空视为失败（避免把 reasoning 当摘要）。
- **诊断**：`pi_status({verbose:true})` 输出 pi 版本、artifact 策略、日志级别、池状态与本次 `_meta` 键；server 启动首个 tools/call 会把 `_meta` 键写进 stderr，便于真机核对。
- **日志分级**：`lib/logger.mjs`，`PI_BRIDGE_LOG_LEVEL`（debug/info/warn/error），stdout 仍只走协议。
- **hook trace**：每次 UserPromptSubmit / Stop 追加一行 `{hook, enabled, source, injected, ...}` 到插件数据目录的 `hook-trace.jsonl`（最多 200 行，`PI_BRIDGE_HOOK_TRACE=0` 关闭）。hook 的 stdout 属于协议，trace 是唯一可靠的真机核对手段。

### 12.4 尚未覆盖（下一步）

1. MCP progress 在 ZCode UI 的实际展示形态，仍需在客户端实测（§10.1）；`progressToken` 仅在客户端注册 `onProgress` 时注入。
2. Stop hook 的每轮延迟需要基准数据后再考虑默认开启（§10.2）。
3. 多会话并发时 Splash 的排队策略未做压测（§10.3）。
4. 不传 `run_id` 的 `pi_abort` 仍是“中止当前 active run”；并行委托时请先 `pi_status` 拿 run id 再按 id 取消（`pi_steer` 现同样支持 run_id）。
5. RPC 单条记录超过 `PI_BRIDGE_MAX_LINE_BYTES` 会判协议异常并重启进程；极端大的 tool result 仍可能触发（默认 16MB 已远大于 pi 自身的截断）。
6. Phase 4（Workflow 模板 / 多后端编排）未启动，符合非目标 N2。

### 12.5 真机验证记录（2026-12-12）

插件以 inline 目录方式安装（`plugins.dirs` + `pi-bridge@inline`），在真实 ZCode 会话中核对：

| 项 | 证据 |
|---|---|
| 插件加载 | `mcp.server.connected`：`mcpServerName=plugin:pi-bridge:pi`，`toolCount=6`，stdio，session 隔离 |
| 0.4.x 代码生效 | 会话内调用 `pi_status({verbose:true})` 返回 `pi-version: 1.10.0`、artifact 位于 `plugins/data/pi-bridge@inline/artifacts` |
| `_meta` 透传 | 同一次调用返回 `meta: trace_id,span_id,parent_span_id,session_id,turn_id,runtime_scope,workspace_path,workspace_key,client_mode,delivery_kind,com.zcode/request-context,progressToken +progressToken` |
| `delegation_hint` 开关 | 新会话 prompt 含“让 pi”：设置 false 时模型请求无注入；true 时出现逐字注入（model-io 对比） |
| `stop_review` 开关 | `hook-trace.jsonl`：true 时 `Stop enabled:true source:"settings"`；false 时 `enabled:false source:"settings"` |
| 插件内真实委托 | 本会话经插件调用 `pi_delegate` 跑 `sleep 8`：返回 `run: run-d3d206`、`exit=0`、`tools: bash×1`、9.9s |
| 生产使用 | 日志中另一真实会话（另一个本地项目工作区）已用 `plugin:pi-bridge:pi` 的 `pi_delegate` 跑过 6–9 分钟任务 |
| progress 协议路径 | `pi_status(verbose)` 的 `meta` 显示 `+progressToken`（客户端已注册 onProgress）；服务端 progress 通知有单测/集成测覆盖 |
| progress 展示形态 | bundle 追踪：MCP `onProgress` → `H_c()` 生成 `tool_call_progress` 事件（payload: toolCallId/toolName/elapsedMs/progress/total?/message?）→ `onToolCallProgress()` 只在工具行 `status==="running"` 时 `row.upserted`，写入 `progress{fraction?,total?,message?}`；message 截断 200 字符，fraction 需要 `total` |
| progress 实拍 | 15s 委托执行到第 10 秒截屏：**消息流的工具卡片**上显示 `MCP Pi Delegate · [进度条] pi 正在 bash: sleep 15`；页面底部只有 turn 级“工作中 3 分 54 秒”。即位置是工具卡片，不是状态栏；我们没有发 `total`，所以进度条是不确定态、不显示百分比。见 `docs/images/progress-card.png` |
| progress 运行时 | 12.3s 真实委托（run-d337c7）期间，`tool_usage` 中该工具行 23:09:38–23:09:51 持续 `running`，结束后 `completed`；说明 tool row 全程存在，progress 事件有挂载对象 |
| 我们的 progress 内容 | 服务端只发 `{progress, message}`、不发 `total`，因此 UI 显示文本进度（如“pi 正在 bash: sleep 12”），不显示百分比/进度条 |

