#!/usr/bin/env bash
# No root, network, Docker or package manager required. Run with Bash 4+.
set -euo pipefail
source "$(dirname "$0")/../install.sh"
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
    'buildx version') [[ -e buildx ]];;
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
      docker-buildx*) touch buildx;;
    esac
  done
}

ID=debian
if (ensure_dependencies --check); then exit 1; fi
[[ ! -e .install.lock && ! -e services && ! -e apt.log ]]
ensure_dependencies --deps-only
[[ -e repo && ! -e state ]]
grep -qx 'install -y --no-remove util-linux curl' apt.log
grep -qx 'install -y --no-remove docker-ce containerd.io docker-ce-cli docker-compose-plugin docker-buildx-plugin' apt.log
cp apt.log before
ensure_dependencies --check
ensure_dependencies --deps-only
cmp before apt.log

# Existing distro CLI with missing daemon, legacy Compose and no Buildx.
touch distro
rm engine modern buildx repo
ensure_dependencies --deps-only
[[ ! -e repo ]]
grep -qx 'install -y --no-remove docker.io docker-compose docker-buildx' apt.log
ID=ubuntu
rm compose modern
ensure_dependencies --deps-only
grep -qx 'install -y --no-remove docker-compose-v2' apt.log
echo 'Installer tests passed'

# Stop at the build boundary and verify an upgrade never replaces secrets.
getent(){ return 0; }
install(){
  if [[ $4 == -o ]]; then shift 7; else shift 3; fi
  mkdir -p "$@"
}
chown(){ return 0; }
stat(){ echo 100; }
docker(){
  case "$*" in
    'network inspect paas-net'|'compose --env-file state/compose.env config -q') return 0;;
    'build -t viberun:local .') exit 0;;
    *) fail "Unexpected docker command $*";;
  esac
}
(deploy_platform) <<< 'example.com' > first.log
grep -Eq "^ADMIN_PASSWORD='[0-9a-f]{16}'$" state/server.env
password=$(sed -n "s/^ADMIN_PASSWORD='\(.*\)'$/\1/p" state/server.env)
[[ $password != "$(generate_admin_password)" ]]
if grep -Fq "$password" first.log; then exit 1; fi
grep -Eq '^MASTER_KEY=[0-9a-f]{64}$' state/server.env
grep -Eq '^JWT_SECRET=[0-9a-f]{64}$' state/server.env
cp state/server.env saved.env
(deploy_platform) </dev/null
cmp saved.env state/server.env
echo 'Configuration reuse passed'
