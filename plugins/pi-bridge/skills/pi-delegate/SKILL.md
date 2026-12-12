---
name: pi-delegate
description: Use when a task should be delegated to the local pi coding agent (pi CLI) instead of done inline — large multi-step refactors, independent verification, parallel work, or when you want pi's own tools and model (default splash/qwen4) to execute while ZCode keeps its context small. Also use when the user says "让 pi 去做" / "交给 pi" / "pi 子智能体", or when a delegated task needs progress checks, cancellation, or steering mid-run.
---

# Delegating to pi

The `pi-bridge` MCP server runs the local pi coding agent as a long-lived RPC session. pi has its own agent loop with read/bash/edit/write tools and its own model (default `splash/qwen4`, local). Your context stays small: you get streamed progress, then a compact result.

## Tools

| Tool | Use for |
|---|---|
| `pi_delegate` | Delegate a task. Required: `task`. Optional: `cwd`, `model`, `thinking`, `session`, `approve`, `timeout_s`, `output_mode`, `tools`, `ui_policy`. |
| `pi_continue` | Follow-up on the most recent pi session in that directory (`-c`). |
| `pi_status` | Check the live session: model, streaming?, active/queued `run:` ids, message count, tokens/context, idle time. `verbose: true` adds version/paths/log level/`_meta` keys. |
| `pi_tasks` | Snapshot every pi session in this process: active/queued runs, PID, model, tokens/context. `format: "json"` for structured output. |
| `pi_abort` | Stop a task. Pass `run_id` to target exactly one run: queued runs are cancelled without touching the active one; running runs get abort (then SIGKILL after 10s). Omit it to stop the active run. |
| `pi_steer` | Inject a correction while pi is running. Delivered after the current tool calls, before the next model call. Pass `run_id` to target a specific *running* run; queued/finished runs are rejected. |
| `pi_read_artifact` | Page through a full output file produced by `artifact` / `summary` mode. `list: true` lists existing artifacts newest-first. |

## Sessions

- Default `session: "affinity"`: the same ZCode session resumes the same long-lived pi session. Later delegations remember earlier work without you re-explaining.
- `session: "none"`: ephemeral, fresh process, closed after the call.
- `session: "continue"`: pi's most recent session for that directory.
- `session: "<id>"`: explicit pi session id.
- Different `cwd`, ZCode session, or `tools` allowlist → different pi process (pool max 4, LRU, 30 min idle). When all slots are busy the bridge queues the request instead of failing immediately.

## Choose output_mode

| Mode | Returns to context | Use for |
|---|---|---|
| `full` | Truncated output (head 24k + tail 8k) | Short tasks |
| `artifact` | Head/tail + file path | Long output you may need later |
| `summary` | ≤12-line local-model summary + file path | Exploratory work; keeps context small |

## While a task runs

- Long tasks: pass `timeout_s` explicitly (up to 3600). The bridge keeps the MCP call alive with progress notifications; on timeout it aborts, then kills the process group.
- If the user redirects mid-run, call `pi_steer` instead of abort-and-restart.
- To check on a long run, call `pi_status` (it shows the active `run:` id and any `queued:` ids); to stop a specific one, pass that `run_id` to `pi_abort` so parallel delegations are not affected.

## Rules

- Give pi a self-contained task: it does not see this conversation. Include paths, constraints, acceptance criteria, expected deliverable.
- pi edits files directly with the user's permissions; report what changed.
- Relay pi's result faithfully: when the result says `exit!=0` or `isError`, do not claim success. Crashes mid-run are reported as errors, not silently retried.
- Set `approve: true` when pi hits project-trust prompts in a new directory.
- `tools` only applies when a new pi process starts; keep it stable for a session.
- Extension dialogs (pi asking a question) are auto-declined by default; the result notes it. Override per call with `ui_policy: "allow"` only for extensions you trust (confirm→true, select→first option; input/editor still declined).
