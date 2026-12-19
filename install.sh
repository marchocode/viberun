#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_SOURCE=${BASH_SOURCE[0]:-}
RAW_BASE=${VIBERUN_RAW_BASE:-https://raw.githubusercontent.com/marchocode/viberun/main}

fail(){ echo "$*" >&2; exit 1; }
has(){ command -v "$1" >/dev/null 2>&1; }

# The host supplies Docker and basic utilities. Node, npm and bubblewrap live in the image.
host_packages(){
  local pair
  for pair in flock:util-linux getent:libc-bin curl:curl openssl:openssl sed:sed grep:grep \
    install:coreutils stat:coreutils chmod:coreutils chown:coreutils mv:coreutils sleep:coreutils; do
    has "${pair%:*}" || echo "${pair#*:}"
  done
  [[ -s /etc/ssl/certs/ca-certificates.crt || -s /etc/pki/tls/certs/ca-bundle.crt ]] || echo ca-certificates
}

compose_ready(){
  local help
  docker compose version >/dev/null 2>&1 &&
    help=$(docker compose up --help 2>/dev/null) && [[ $help == *--wait-timeout* ]]
}

docker_components(){
  has docker || echo cli
  [[ $(systemctl show docker.service -p LoadState --value 2>/dev/null) == loaded ]] || echo engine
  compose_ready || echo compose
}

apt_updated=0
apt_refresh(){
  [[ $apt_updated == 0 ]] || return 0
  [[ $ID == debian || $ID == ubuntu ]] && has apt-get && has apt-cache ||
    fail "自动安装支持 Debian 和 Ubuntu。请先安装列出的依赖。"
  (umask 022; apt-get update)
  apt_updated=1
}

install_packages(){
  (($#)) || return 0
  apt_refresh
  echo "正在安装 $*"
  (umask 022; DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove "$@")
  hash -r
}

candidate(){
  local version
  version=$(LC_ALL=C apt-cache policy "$1" | sed -n 's/^ *Candidate: //p')
  [[ -n $version && $version != '(none)' ]] || return 1
  printf '%s\n' "$version"
}

docker_repo(){
  local codename=${VERSION_CODENAME:-} key=/etc/apt/keyrings/viberun-docker.asc
  [[ -n $codename ]] || fail '无法识别系统版本代号'
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL --retry 3 "https://download.docker.com/linux/$ID/gpg" -o "$key.new"
  chmod 644 "$key.new"
  mv "$key.new" "$key"
  (umask 022; echo "deb [arch=$(dpkg --print-architecture) signed-by=$key] https://download.docker.com/linux/$ID $codename stable" > /etc/apt/sources.list.d/viberun-docker.list)
  apt_updated=0
  apt_refresh
}

install_docker_components(){
  local missing=" $* " family=ce version pkg
  local -a packages=()
  apt_refresh
  # Keep distro Docker and Docker CE packages separate on existing hosts.
  if { dpkg-query -W -f='${db:Status-Status}\n' docker.io docker-cli 2>/dev/null || true; } | grep -x installed >/dev/null; then
    family=distro
  elif [[ $missing == *' engine '* || $missing == *' cli '* ]]; then
    candidate docker-ce >/dev/null || docker_repo
  elif ! candidate docker-ce-cli >/dev/null; then
    family=distro
  fi
  if [[ $family == ce ]]; then
    [[ $missing != *' engine '* ]] || packages+=(docker-ce containerd.io)
    [[ $missing != *' cli '* ]] || packages+=(docker-ce-cli)
    [[ $missing != *' compose '* ]] || packages+=(docker-compose-plugin)
  else
    [[ $missing != *' engine '* ]] || packages+=(docker.io)
    if [[ $missing == *' cli '* ]]; then
      if candidate docker-cli >/dev/null; then packages+=(docker-cli); else packages+=(docker.io); fi
    fi
    if [[ $missing == *' compose '* ]]; then
      for pkg in docker-compose-v2 docker-compose; do
        if version=$(candidate "$pkg") && dpkg --compare-versions "$version" ge 2; then
          packages+=("$pkg")
          break
        fi
      done
      [[ " ${packages[*]} " == *' docker-compose'* ]] || fail '当前软件源缺少 Compose v2，请配置兼容的软件源后重试'
    fi
  fi
  install_packages "${packages[@]}"
}

systemd_ready(){ has systemctl && [[ -d /run/systemd/system ]]; }
socket_ready(){ [[ -S /var/run/docker.sock ]]; }

ensure_dependencies(){
  local mode=$1 missing pkg
  local -a packages=() components=()
  systemd_ready || fail '请在运行 systemd 的 Linux 主机上执行'
  for pkg in $(host_packages); do
    [[ " ${packages[*]} " == *" $pkg "* ]] || packages+=("$pkg")
  done
  mapfile -t components < <(docker_components)
  if (( ${#packages[@]} )); then echo "缺少系统依赖 ${packages[*]}"; fi
  if (( ${#components[@]} )); then echo "缺少或不兼容的 Docker 组件 ${components[*]}"; fi
  if [[ $mode == --check ]]; then
    (( ${#packages[@]} + ${#components[@]} == 0 )) || return 1
  else
    install_packages "${packages[@]}"
    missing=$(host_packages)
    [[ -z $missing ]] || fail "仍缺少系统依赖 $missing"
    exec 9>.install.lock
    flock -n 9 || fail '已有安装任务运行中'
    if (( ${#components[@]} )); then
      install_docker_components "${components[@]}"
      systemctl daemon-reload
      missing=$(docker_components)
      [[ -z $missing ]] || fail "Docker 组件验证失败 $missing"
    fi
    systemctl enable --now docker
  fi
  socket_ready || fail '未找到本机 Docker 套接字，请检查 docker.service'
  docker info >/dev/null || fail '无法连接 Docker，请查看 journalctl -u docker'
  echo '系统依赖、Docker Engine 和 Compose 已就绪'
}

as_root(){
  if (( EUID == 0 )); then "$@"; else sudo "$@"; fi
}

bootstrap(){
  local mode=$1 target=${VIBERUN_DIR:-/opt/viberun} script tmpdir parent status=0
  local -a run=()
  [[ $target == /* && $target != / ]] || fail '安装目录必须为绝对路径'
  if (( EUID != 0 )); then
    has sudo || fail '请使用 root 登录或安装 sudo'
    run+=(sudo)
  fi
  [[ -z ${VIBERUN_RAW_BASE:-} ]] || run+=(env "VIBERUN_RAW_BASE=$VIBERUN_RAW_BASE")
  run+=(bash)
  has curl || fail '缺少 curl，请先安装 curl'
  if [[ $mode != install ]]; then
    tmpdir=$(mktemp -d)
    trap 'rm -rf -- "$tmpdir"' EXIT
    curl -fsSL --retry 3 "$RAW_BASE/install.sh" -o "$tmpdir/install.sh"
    "${run[@]}" "$tmpdir/install.sh" "$mode" || status=$?
    rm -rf -- "$tmpdir"
    trap - EXIT
    return "$status"
  fi
  if [[ -e $target || -L $target ]]; then
    fail "$target 已存在。请在已有安装目录中运行 sudo bash install.sh，或先检查该目录。"
  fi
  script=$(mktemp)
  trap 'rm -f -- "$script"' EXIT
  curl -fsSL --retry 3 "$RAW_BASE/install.sh" -o "$script"
  parent=${target%/*}
  [[ -d ${parent:-/} ]] || as_root install -d -m 0755 "${parent:-/}"
  as_root mkdir -- "$target"
  as_root chmod 0755 "$target"
  as_root install -m 0755 "$script" "$target/install.sh"
  rm -f -- "$script"
  trap - EXIT
  if [[ -z $SCRIPT_SOURCE && ! -t 0 ]] && { true </dev/tty; } 2>/dev/null; then
    exec "${run[@]}" "$target/install.sh" </dev/tty
  fi
  exec "${run[@]}" "$target/install.sh"
}

main(){
  local mode=${1:-install} dir
  case "$mode" in
    --check|--deps-only|install) ;;
    *) fail '用法 sudo bash install.sh [--check|--deps-only]' ;;
  esac
  (( $# <= 1 )) || fail '只接受一个安装选项'
  if [[ ! -f $SCRIPT_SOURCE ]]; then
    bootstrap "$mode"
    return
  fi
  if (( EUID != 0 )); then
    local -a run=(sudo)
    has sudo || fail '请使用 root 登录或安装 sudo'
    [[ -z ${VIBERUN_RAW_BASE:-} ]] || run+=(env "VIBERUN_RAW_BASE=$VIBERUN_RAW_BASE")
    exec "${run[@]}" bash "$SCRIPT_SOURCE" "$@"
  fi
  [[ -r /etc/os-release ]] || fail '无法识别 Linux 发行版'
  . /etc/os-release
  if [[ $SCRIPT_SOURCE == */* ]]; then
    dir=${SCRIPT_SOURCE%/*}
    cd -- "${dir:-/}"
  fi
  export DOCKER_HOST=unix:///var/run/docker.sock
  unset DOCKER_CONTEXT
  ensure_dependencies "$mode"
  if [[ $mode == install ]]; then deploy_platform; fi
}

generate_admin_password(){
  local uuid
  if [[ -r /proc/sys/kernel/random/uuid ]]; then
    IFS= read -r uuid < /proc/sys/kernel/random/uuid
  else
    uuid=$(uuidgen)
  fi
  uuid=${uuid,,}
  [[ $uuid =~ ^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] ||
    fail '无法生成随机 UUID'
  # Skip the version and variant bits.
  printf '%s%s' "${uuid:0:8}" "${uuid: -8}"
}

prepare_compose(){
  local file=docker-compose.yaml
  if [[ ! -f $file ]]; then
    curl -fsSL --retry 3 "$RAW_BASE/docker-compose.yaml" -o "$file.new"
    mv "$file.new" "$file"
  fi
  # Extract the literal JSON extension without requiring a YAML parser on the host.
  sed -n '/^x-seccomp: |$/,/^[^ ]/s/^  //p' "$file" >state/seccomp.json.new
  [[ -s state/seccomp.json.new ]] || fail 'docker-compose.yaml 缺少 x-seccomp 沙箱配置'
  mv state/seccomp.json.new state/seccomp.json
}

deploy_platform(){
  local domain label host password master_key jwt_secret
  install -d -m 700 state state/certs
  prepare_compose
  if [[ ! -f state/server.env ]]; then
    [[ ! -e state/data/control.sqlite ]] || fail '发现已有数据库，请先恢复原 state/server.env'
    read -rp 'DOMAIN (例如 viberun.dev) > ' domain
    domain=${domain,,}
  else
    domain=$(sed -n 's/^DOMAIN=//p' state/server.env)
  fi
  label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
  [[ ${#domain} -le 189 && $domain =~ ^($label\.)+[a-z]{2,63}$ ]] || fail '请输入有效域名，不含协议或路径'
  for host in "$domain" "vr-$(openssl rand -hex 5).$domain"; do
    getent ahostsv4 "$host" >/dev/null || fail "请检查 @ 和 * 的 A 记录，无法解析 $host"
  done
  if [[ ! -f state/server.env ]]; then
    password=$(generate_admin_password)
    master_key=$(openssl rand -hex 32)
    jwt_secret=$(openssl rand -hex 32)
    {
      printf "ADMIN_PASSWORD='%s'\n" "$password"
      echo "DOMAIN=$domain"
      echo "MASTER_KEY=$master_key"
      echo "JWT_SECRET=$jwt_secret"
    } >state/server.env.new
    unset master_key jwt_secret
    mv state/server.env.new state/server.env
    if [[ -t 1 ]]; then
      printf '首次安装的管理员密码（仅显示一次，请妥善保存） %s\n' "$password"
    else
      echo '管理员密码已生成，请在安装目录的 state/server.env 中查看 ADMIN_PASSWORD'
    fi
    unset password
  fi
  chmod 600 state/server.env
  chown 1000:1000 state/server.env
  install -d -m 700 -o 1000 -g 1000 state/data state/workspaces
  export DOMAIN="$domain"
  DOCKER_GID=$(stat -c '%g' /var/run/docker.sock)
  export DOCKER_GID
  printf 'DOMAIN=%s\nDOCKER_GID=%s\n' "$DOMAIN" "$DOCKER_GID" >state/compose.env
  docker network inspect paas-net >/dev/null 2>&1 || docker network create paas-net
  compose(){ docker compose -f docker-compose.yaml --env-file state/compose.env "$@"; }
  compose config -q
  compose pull
  compose run --no-deps --rm platform bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts \
    --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --dev /dev --proc /proc /usr/bin/true
  compose up -d --no-build --wait --wait-timeout 90
  echo "正在等待 Let's Encrypt 为 $DOMAIN 签发证书…"
  for _ in {1..30}; do
    if curl -fsS --max-time 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/health" 2>/dev/null | grep -q '"ok":true'; then
      echo "VibeRun 已上线 https://$DOMAIN"
      return 0
    fi
    sleep 4
  done
  compose logs --tail 20 traefik
  fail '控制面已启动，HTTPS 尚未验证。请检查 DNS 和公网 TCP 80/443 后重试。'
}

if [[ ${SCRIPT_SOURCE:-$0} == "$0" ]]; then main "$@"; fi
