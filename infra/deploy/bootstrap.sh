#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 EC2 instance for the URLGen origin.
#
#   sudo -i
#   git clone https://github.com/<you>/URLgen.git /opt/urlgen/src
#   bash /opt/urlgen/src/infra/deploy/bootstrap.sh
#
# Safe to re-run: every step checks before it acts. Installs Docker (from
# Docker's own apt repository), the AWS CLI v2, a 2 GB swap file, and two systemd
# timers — the DuckDNS updater and the daily Safe Browsing re-scan. Starts no
# application containers; deploy.sh does that.
set -euo pipefail

# shellcheck source=lib.sh
source "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root

log "swap"
if [ -z "$(swapon --show=NAME --noheadings)" ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi
# Swap is the safety net, not working memory: prefer dropping caches to swapping.
echo 'vm.swappiness=10' >/etc/sysctl.d/99-urlgen.conf
sysctl -q --system

log "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git jq unzip >/dev/null

if ! command -v docker >/dev/null; then
  log "docker"
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  # shellcheck source=/dev/null
  codename=$(. /etc/os-release && echo "$VERSION_CODENAME")
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $codename stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
systemctl enable --now docker >/dev/null

if ! command -v aws >/dev/null; then
  log "aws cli"
  work=$(mktemp -d)
  curl -fsSL https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o "$work/awscliv2.zip"
  unzip -q "$work/awscliv2.zip" -d "$work"
  "$work/aws/install" >/dev/null
  rm -rf "$work"
fi

log "configuration from SSM"
render_env

log "systemd timers"
install -m 0644 "$URLGEN_SRC"/infra/deploy/systemd/*.service "$URLGEN_SRC"/infra/deploy/systemd/*.timer \
  /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now urlgen-duckdns.timer urlgen-rescan.timer >/dev/null

log "pointing the DuckDNS name at this instance"
systemctl start urlgen-duckdns.service

log "bootstrap complete — next: bash $URLGEN_SRC/infra/deploy/deploy.sh"
