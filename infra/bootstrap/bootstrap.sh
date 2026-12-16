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
firewall_changed=0

# Oracle's Ubuntu images ship "REJECT --reject-with icmp-host-prohibited" in INPUT and FORWARD,
# persisted in /etc/iptables/rules.v4. Delete only those rules, in every iptables backend present,
# and drop them from the saved files. Never flush: Docker owns chains and NAT rules (D38).
remove_oracle_rejects() {
  local ipt chain
  for ipt in iptables iptables-legacy iptables-nft; do
    command -v "$ipt" >/dev/null 2>&1 || continue
    for chain in INPUT FORWARD; do
      while "$ipt" -w -C "$chain" -j REJECT --reject-with icmp-host-prohibited 2>/dev/null; do
        "$ipt" -w -D "$chain" -j REJECT --reject-with icmp-host-prohibited
        firewall_changed=1
      done
    done
  done
  local f
  for f in /etc/iptables/rules.v4 /etc/iptables/rules.v6; do
    if [[ -f $f ]] && grep -q -- '-j REJECT --reject-with icmp-host-prohibited' "$f"; then
      sed -i '/-j REJECT --reject-with icmp-host-prohibited/d' "$f"
      firewall_changed=1
    fi
  done
}

echo "==> 1. apt upgrade"
apt-get update
apt-get -y upgrade
apt-get -y install ca-certificates curl ufw unattended-upgrades

echo "==> 2. Remove Oracle's image REJECT rules, before Docker adds its own (ufw only)"
remove_oracle_rejects

echo "==> 3. Docker Engine and the compose plugin (Docker's apt repo)"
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

echo "==> 4. User deploy"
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

echo "==> 5. sshd: keys only, no root"
cat > /etc/ssh/sshd_config.d/90-keepalive.conf <<'CONF'
PasswordAuthentication no
PermitRootLogin no
CONF
sshd -t
systemctl reload ssh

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

if [[ $firewall_changed == 1 ]]; then
  echo "==> Firewall changed: restart Docker so it re-creates its chains"
  systemctl restart docker
fi

echo "Done. Next: put origin.pem/origin.key in $KA_ROOT/certs and write $KA_ROOT/.env (mode 600)."
