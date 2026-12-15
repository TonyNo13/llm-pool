#!/usr/bin/env sh
# macOS / Linux 手动启动（调试用）。装了 DSH 插件的话不用手动跑，DSH 会自己拉起。
set -eu

here="$(cd "$(dirname "$0")" && pwd)"

if command -v node >/dev/null 2>&1; then
  NODE=node
elif [ -x "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node" ]; then
  NODE="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"
else
  echo "找不到 node，请先安装 Node.js >= 20" >&2
  exit 1
fi

exec "$NODE" "$here/src/server.mjs" "$@"
