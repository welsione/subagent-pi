#!/bin/sh
# 插件 hook 启动器。
#
# 用途：ZCode 从 GUI 启动时 PATH 往往不含 Homebrew，直接写 "node" 可能找不到。
# 这里按顺序解析 node；任何失败都 exit 0 —— hook 不应阻塞会话。
#
# 用法：run-hook.sh <hook-name>.mjs [args...]

set -u

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd) || exit 0
root=${CLAUDE_PLUGIN_ROOT:-${ZCODE_PLUGIN_ROOT:-$(dirname "$script_dir")}}
script="$script_dir/$1"
[ -f "$script" ] || exit 0
shift

node_bin=${PI_BRIDGE_NODE:-}
if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
  node_bin=$(command -v node 2>/dev/null || true)
fi
if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$candidate" ]; then
      node_bin=$candidate
      break
    fi
  done
fi
[ -n "$node_bin" ] || exit 0

# 插件根目录在 hook 命令里可能没展开（不同版本行为不一），这里兜底注入
CLAUDE_PLUGIN_ROOT=${CLAUDE_PLUGIN_ROOT:-$root}
ZCODE_PLUGIN_ROOT=${ZCODE_PLUGIN_ROOT:-$root}
export CLAUDE_PLUGIN_ROOT ZCODE_PLUGIN_ROOT

"$node_bin" "$script" "$@"
code=$?
# 2 是 hook 协议里的“阻断”，保留；其余非零一律当失败但放行
if [ "$code" -eq 2 ]; then
  exit 2
fi
exit 0
