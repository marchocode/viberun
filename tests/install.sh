#!/usr/bin/env bash
# No root, network, Docker or package manager required. Run with Bash 4+.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/install.sh"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"

systemd_ready(){ return 0; }
socket_ready(){ return 0; }
systemctl(){
  if [[ $1 == show ]]; then
    if [[ -e engine ]]; then echo loaded; else echo not-found; fi
  else
    echo "$*" >> services
  fi
}
flock(){ [[ -e utils ]]; }
host_packages(){ if [[ ! -e utils ]]; then echo util-linux; echo curl; fi; }
has(){ [[ $1 != docker || -e cli ]]; }
docker(){
  case "$*" in
    'compose version') [[ -e compose ]];;
    'compose up --help') if [[ -e modern ]]; then echo --wait-timeout; fi;;
    info) [[ -e engine && -e cli ]];;
    *) fail "Unexpected docker command $*";;
  esac
}
dpkg-query(){ if [[ -e distro ]]; then echo installed; fi; return 1; }
dpkg(){ [[ $2 == 2.* ]]; }
docker_repo(){ touch repo; }
apt-cache(){
  case "$2" in
    docker-compose) echo '  Candidate: 2.26.1-4';;
    docker-compose-v2) if [[ $ID == ubuntu ]]; then echo '  Candidate: 2.33.0'; fi;;
    *) echo '  Candidate: (none)';;
  esac
}
apt-get(){
  echo "$*" >> apt.log
  if [[ $1 == update ]]; then return 0; fi
  [[ $* == 'install -y --no-remove '* ]] || exit 1
  for package in "$@"; do
    case $package in
      util-linux) touch utils;;
      docker-ce|docker.io) touch engine;;
      docker-ce-cli) touch cli;;
      docker-compose*) touch compose modern;;
    esac
  done
}

ID=debian
if (ensure_dependencies --check); then exit 1; fi
[[ ! -e .install.lock && ! -e services && ! -e apt.log ]]
ensure_dependencies --deps-only
[[ -e repo && ! -e state ]]
grep -qx 'install -y --no-remove util-linux curl' apt.log
grep -qx 'install -y --no-remove docker-ce containerd.io docker-ce-cli docker-compose-plugin' apt.log
cp apt.log before
ensure_dependencies --check
ensure_dependencies --deps-only
cmp before apt.log

# Existing distro CLI with missing daemon and legacy Compose.
touch distro
rm engine modern repo
ensure_dependencies --deps-only
[[ ! -e repo ]]
grep -qx 'install -y --no-remove docker.io docker-compose' apt.log
ID=ubuntu
rm compose modern
ensure_dependencies --deps-only
grep -qx 'install -y --no-remove docker-compose-v2' apt.log
echo 'Installer tests passed'

# Exercise the full deployment without a source checkout or Docker daemon.
getent(){ return 0; }
install(){
  if [[ $4 == -o ]]; then shift 7; else shift 3; fi
  mkdir -p "$@"
}
chown(){ return 0; }
stat(){ echo 100; }
curl(){
  case "$*" in
    *'https://raw.githubusercontent.com/marchocode/viberun/main/docker-compose.yaml -o docker-compose.yaml.new')
      cp "$root/docker-compose.yaml" docker-compose.yaml.new
      echo download >> downloads;;
    *'https://example.com/health') echo '{"ok":true}';;
    *) fail "Unexpected URL $*";;
  esac
}
docker(){
  if [[ $* == 'network inspect paas-net' ]]; then return 0; fi
  [[ $* == 'compose -f docker-compose.yaml --env-file state/compose.env '* ]] || fail "Unexpected docker command $*"
  shift 5
  case "$*" in
    'config -q') [[ -s state/seccomp.json ]];;
    pull) touch pulled;;
    'run --no-deps --rm platform bwrap '*) [[ -e pulled ]] && touch sandboxed;;
    'up -d --no-build --wait --wait-timeout 90') [[ -e sandboxed ]] && touch started;;
    *) fail "Unexpected compose command $*";;
  esac
}
(deploy_platform) <<< 'example.com' > first.log
[[ -e started && ! -e Dockerfile && ! -e seccomp.json ]]
grep -Fxq '    image: marchocode/viberun:latest' docker-compose.yaml
if grep -q '^ *build:' docker-compose.yaml; then exit 1; fi
if command -v node >/dev/null; then
  node -e 'require("node:assert/strict").deepEqual(require("./state/seccomp.json"),require(process.argv[1]))' "$root/seccomp.json"
fi
grep -Eq "^ADMIN_PASSWORD='[0-9a-f]{16}'$" state/server.env
password=$(sed -n "s/^ADMIN_PASSWORD='\(.*\)'$/\1/p" state/server.env)
[[ $password != "$(generate_admin_password)" ]]
if grep -Fq "$password" first.log; then exit 1; fi
grep -Eq '^MASTER_KEY=[0-9a-f]{64}$' state/server.env
grep -Eq '^JWT_SECRET=[0-9a-f]{64}$' state/server.env
cp state/server.env saved.env
(deploy_platform) </dev/null
cmp saved.env state/server.env
[[ $(cat downloads) == download ]]
echo 'Prebuilt image deployment passed'
echo 'Configuration reuse passed'

# Exercise single-script remote bootstrap without root or network.
[[ ! -e "$root/get.sh" ]]
mkdir -p "$tmp/bin"
cat >"$tmp/bin/sudo" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$SUDO_LOG"
exec "$@"
EOF
cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
out=${*: -1}
cat >"$out" <<'INNER'
#!/usr/bin/env bash
cd -- "${BASH_SOURCE[0]%/*}"
printf '%s|%s\n' "$(pwd -P)" "$*" > "$BOOT_LOG"
INNER
EOF
chmod +x "$tmp/bin/sudo" "$tmp/bin/curl"

target="$(cd "$tmp" && pwd -P)/opt/viberun"
BOOT_LOG="$tmp/boot.log" SUDO_LOG="$tmp/sudo.log" VIBERUN_DIR="$target" PATH="$tmp/bin:$PATH" \
  bash <(cat "$root/install.sh")
[[ -x "$target/install.sh" ]]
[[ $(cat "$tmp/boot.log") == "$target|" ]]
if (( EUID != 0 )); then
  grep -Fxq "bash $target/install.sh" "$tmp/sudo.log"
fi
if BOOT_LOG="$tmp/boot.log" SUDO_LOG="$tmp/sudo.log" VIBERUN_DIR="$target" PATH="$tmp/bin:$PATH" \
  bash <(cat "$root/install.sh") 2>"$tmp/err.log"; then
  exit 1
fi
grep -Fq "$target 已存在" "$tmp/err.log"

check_target="$(cd "$tmp" && pwd -P)/opt/unused"
BOOT_LOG="$tmp/check.log" SUDO_LOG="$tmp/sudo.log" VIBERUN_DIR="$check_target" PATH="$tmp/bin:$PATH" \
  bash <(cat "$root/install.sh") --check
[[ ! -e "$check_target" ]]
check_log=$(cat "$tmp/check.log")
[[ $check_log == *"|--check" ]]
check_dir=${check_log%'|--check'}
[[ ! -e $check_dir ]]

pipe_target="$(cd "$tmp" && pwd -P)/opt/piped"
BOOT_LOG="$tmp/pipe.log" SUDO_LOG="$tmp/sudo.log" VIBERUN_DIR="$pipe_target" PATH="$tmp/bin:$PATH" \
  bash < "$root/install.sh"
[[ -x "$pipe_target/install.sh" ]]
[[ $(cat "$tmp/pipe.log") == "$pipe_target|" ]]
echo 'Single-script bootstrap passed'
