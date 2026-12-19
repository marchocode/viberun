#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
fail(){ echo "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || fail '请使用 sudo bash install.sh'
[[ -f Dockerfile && -f docker-compose.yml && -f package-lock.json ]] || fail '请在完整源码目录中运行'
exec 9>.install.lock
flock -n 9 || fail '已有安装任务运行中'
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1 || ! command -v openssl >/dev/null || ! command -v curl >/dev/null; then
  . /etc/os-release
  [[ $ID == debian || $ID == ubuntu ]] || fail '请先安装 Docker Engine、Compose v2、openssl 和 curl'
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y ca-certificates curl openssl
  if ! command -v docker >/dev/null; then
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/viberun-docker.asc
    chmod 644 /etc/apt/keyrings/viberun-docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/viberun-docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" >/etc/apt/sources.list.d/viberun-docker.list
    chmod 644 /etc/apt/sources.list.d/viberun-docker.list
    apt-get update
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  elif ! docker compose version >/dev/null 2>&1; then
    if apt-cache show docker-compose-plugin >/dev/null 2>&1; then
      apt-get install -y docker-compose-plugin
    elif [[ $ID == ubuntu ]]; then
      apt-get install -y docker-compose-v2
    else
      apt-get install -y docker-compose
    fi
  fi
fi
docker compose version >/dev/null || fail '需要 Docker Compose v2 插件'
systemctl enable --now docker
docker info >/dev/null
[[ -S /var/run/docker.sock ]] || fail '需要本机 Docker 套接字'
install -d -m 700 state state/certs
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
  IFS= read -rs -p 'ADMIN_PASSWORD (12 至 512 个字符，不含单引号) > ' password
  echo
  [[ ${#password} -ge 12 && ${#password} -le 512 && $password != *"'"* ]] || fail '密码格式不符合要求'
  IFS= read -rs -p '请再次输入密码 > ' confirm
  echo
  [[ $password == "$confirm" ]] || fail '两次输入不一致'
  master_key=$(openssl rand -hex 32)
  jwt_secret=$(openssl rand -hex 32)
  {
    printf "ADMIN_PASSWORD='%s'\n" "$password"
    echo "DOMAIN=$domain"
    echo "MASTER_KEY=$master_key"
    echo "JWT_SECRET=$jwt_secret"
  } >state/server.env.new
  unset password confirm master_key jwt_secret
  mv state/server.env.new state/server.env
fi
chmod 600 state/server.env
chown 1000:1000 state/server.env
install -d -m 700 -o 1000 -g 1000 state/data state/workspaces
export DOMAIN="$domain"
DOCKER_GID=$(stat -c '%g' /var/run/docker.sock)
export DOCKER_GID
printf 'DOMAIN=%s\nDOCKER_GID=%s\n' "$DOMAIN" "$DOCKER_GID" >state/compose.env
docker network inspect paas-net >/dev/null 2>&1 || docker network create paas-net
compose(){ docker compose --env-file state/compose.env "$@"; }
compose config -q
docker build -t viberun:local .
compose run --no-deps --rm platform bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --dev /dev --proc /proc /usr/bin/true
compose up -d --no-build --wait --wait-timeout 90
echo "正在等待 Let's Encrypt 为 $DOMAIN 签发证书…"
for attempt in {1..30}; do
  if curl -fsS --max-time 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/health" 2>/dev/null | grep -q '"ok":true'; then
    echo "VibeRun 已上线 https://$DOMAIN"
    exit 0
  fi
  sleep 4
done
compose logs --tail 20 traefik
fail '控制面已启动，HTTPS 尚未验证。请检查 DNS 和公网 TCP 80/443 后重试。'
