#!/bin/bash
# First start of the HealthGuard demo server (Amazon Linux 2023, ARM).
# Installs Docker with the Compose plugin and adds a swap file. Everything else
# arrives with each release, sent by infrastructure/demo/deploy.sh.
set -euxo pipefail

dnf install -y docker
systemctl enable --now docker

# Docker Compose plugin: not in Amazon Linux's packages, so the release binary, checked.
compose_version=v2.40.3
install -d /usr/local/lib/docker/cli-plugins
cd /tmp
curl -fsSL -o docker-compose-linux-aarch64 \
  "https://github.com/docker/compose/releases/download/${compose_version}/docker-compose-linux-aarch64"
curl -fsSL -o checksums.txt \
  "https://github.com/docker/compose/releases/download/${compose_version}/checksums.txt"
grep 'docker-compose-linux-aarch64$' checksums.txt | sha256sum -c -
install -m 0755 docker-compose-linux-aarch64 /usr/local/lib/docker/cli-plugins/docker-compose
rm -f docker-compose-linux-aarch64 checksums.txt

# 2 GB of memory is enough to run the stack; swap covers a restart of everything at once.
if [ ! -f /swapfile ]; then
  dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

install -d -m 0700 /opt/healthguard
