#!/usr/bin/env bash
# Keep stdin attached to the terminal for sudo and install.sh prompts.
bootstrap() {
  set -euo pipefail
  local target=/opt/viberun
  local -a elevate=()
  if (( EUID != 0 )); then
    command -v sudo >/dev/null || { echo '请使用 root 登录或安装 sudo' >&2; return 1; }
    elevate=(sudo)
  fi

  if [[ -e $target || -L $target ]]; then
    echo "$target 已存在。请在已有源码目录中运行 sudo bash install.sh，或先检查该目录。" >&2
    return 1
  fi

  if ! command -v git >/dev/null; then
    command -v apt-get >/dev/null || { echo '请先安装 Git' >&2; return 1; }
    "${elevate[@]}" apt-get update
    "${elevate[@]}" apt-get install -y --no-remove git ca-certificates
  fi

  "${elevate[@]}" git clone --depth 1 --branch main https://github.com/marchocode/viberun.git "$target"
  exec "${elevate[@]}" bash "$target/install.sh"
}

bootstrap
