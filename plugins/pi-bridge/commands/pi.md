---
description: Delegate a task to the local pi coding agent
---
Delegate this task to the local pi agent using the `pi_delegate` tool from the `pi-bridge` MCP server.

Guidance:
- Give pi a self-contained task: it cannot see this conversation. Include paths, constraints, acceptance criteria and the expected deliverable.
- Pick `output_mode`: `full` for short tasks, `artifact` for long output, `summary` for long exploratory work.
- Pass `timeout_s` explicitly for long tasks (up to 3600).
- If pi is already working and the direction changes, use `pi_steer`; to stop it, use `pi_abort`; to check on it, use `pi_status`.
- This ZCode session keeps the same pi session by default (`session: "affinity"`), so follow-ups can reference earlier work.
- Report pi's result faithfully: exit status, files changed, errors. Do not claim success when pi exited non-zero.

Task:
$ARGUMENTS
