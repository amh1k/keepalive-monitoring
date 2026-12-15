#!/usr/bin/env bash
# One-time (and idempotent) setup of the production VM, Ubuntu 24.04 (spec 12.2-12.4, D38, D45).
# Run as root from a checkout (it installs ./systemd/*):  DEPLOY_PUBKEY="ssh-ed25519 AAAA... deploy" bash bootstrap.sh
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "bootstrap.sh must run as root" >&2
  exit 1
fi
: "${DEPLOY_PUBKEY:?set DEPLOY_PUBKEY to the ssh-ed25519 public key of deploy}"
case "$DEPLOY_PUBKEY" in
  ssh-ed25519\ *) ;;
  *) echo "DEPLOY_PUBKEY must be an ssh-ed25519 key" >&2; exit 1 ;;
esac

export DEBIAN_FRONTEND=noninteractive
KA_ROOT=/opt/keepalive

echo "==> 1. apt upgrade"
apt-get update
apt-get -y upgrade
apt-get -y install ca-certificates curl ufw unattended-upgrades

echo "==> 2. Docker Engine and the compose plugin (Docker's apt repo)"
install -m 0755 -d /etc/apt/keyrings
if [[ ! -s /etc/apt/keyrings/docker.asc ]]; then
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
fi
# shellcheck source=/dev/null
codename=$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $codename stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update
apt-get -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker

echo "==> 3. User deploy"
if ! id deploy >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash deploy
fi
usermod -aG docker deploy
install -d -m 0700 -o deploy -g deploy /home/deploy/.ssh
auth=/home/deploy/.ssh/authorized_keys
touch "$auth"
grep -qxF "$DEPLOY_PUBKEY" "$auth" || echo "$DEPLOY_PUBKEY" >> "$auth"
chown deploy:deploy "$auth"
chmod 0600 "$auth"

echo "==> 4. sshd: keys only, no root"
cat > /etc/ssh/sshd_config.d/90-keepalive.conf <<'CONF'
PasswordAuthentication no
PermitRootLogin no
CONF
sshd -t
systemctl reload ssh

echo "==> 5. Remove Oracle's image iptables rules (ufw only)"
if command -v netfilter-persistent >/dev/null 2>&1; then
  netfilter-persistent flush
fi
rm -f /etc/iptables/rules.v4 /etc/iptables/rules.v6

echo "==> 6. ufw: SSH, and 80/443 from Cloudflare only"
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
for list in ips-v4 ips-v6; do
  ranges=$(curl -fsSL "https://www.cloudflare.com/$list")
  for range in $ranges; do
    ufw allow proto tcp from "$range" to any port 80,443 comment cloudflare
  done
done
ufw --force enable

echo "==> 7. vm.overcommit_memory=1 for Redis"
echo "vm.overcommit_memory=1" > /etc/sysctl.d/90-keepalive.conf
sysctl --system >/dev/null

echo "==> 8. Unattended upgrades"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
systemctl enable --now unattended-upgrades

echo "==> 9. $KA_ROOT"
install -d -m 0755 -o deploy -g deploy "$KA_ROOT" "$KA_ROOT/releases"
install -d -m 0700 -o deploy -g deploy "$KA_ROOT/certs"

echo "==> 10. Nightly backup timer (D44)"
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
install -m 0644 "$here/systemd/keepalive-backup.service" "$here/systemd/keepalive-backup.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now keepalive-backup.timer

echo "Done. Next: put origin.pem/origin.key in $KA_ROOT/certs and write $KA_ROOT/.env (mode 600)."
