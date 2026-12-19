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
    echo "$target 已存在。请在已有安装目录中运行 sudo bash install.sh，或先检查该目录。" >&2
    return 1
  fi

  local script
  script=$(mktemp)
  trap 'rm -f -- "$script"' EXIT
  curl -fsSL --retry 3 https://raw.githubusercontent.com/marchocode/viberun/main/install.sh -o "$script"
  "${elevate[@]}" mkdir -p /opt
  "${elevate[@]}" mkdir "$target"
  "${elevate[@]}" install -m 0755 "$script" "$target/install.sh"
  rm -f -- "$script"
  trap - EXIT
  exec "${elevate[@]}" bash "$target/install.sh"
}

bootstrap
