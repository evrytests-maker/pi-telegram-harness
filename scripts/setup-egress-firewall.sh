#!/usr/bin/env bash
set -euo pipefail

# Host-level L3 egress firewall for Tali's Docker `egress-proxy` container.
# Protects against TTL=0 DNS rebinding and proxy misconfiguration by blocking
# all RFC1918, loopback, link-local (169.254.169.254 cloud metadata), CGNAT,
# 6to4, and non-HTTP(S)/DNS traffic originating from `proxy-internet`.
#
# Usage:
#   sudo bash scripts/setup-egress-firewall.sh                  # apply rules now
#   sudo bash scripts/setup-egress-firewall.sh --install-systemd # apply + persist via systemd
#   sudo bash scripts/setup-egress-firewall.sh --status         # show active rules
#   sudo bash scripts/setup-egress-firewall.sh --remove         # remove rules

SUBNET="${TALI_PROXY_SUBNET:-172.30.240.0/24}"
CHAIN="TALI_EGRESS"
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
UNIT_PATH="/etc/systemd/system/tali-egress-firewall.service"

ALLOWED_DNS=(
  9.9.9.9
  1.1.1.2
  149.112.112.112
  1.0.0.2
)

BLOCKED_CIDRS=(
  0.0.0.0/8
  10.0.0.0/8
  100.64.0.0/10
  127.0.0.0/8
  169.254.0.0/16
  172.16.0.0/12
  192.0.0.0/24
  192.0.2.0/24
  192.88.99.0/24
  192.168.0.0/16
  198.18.0.0/15
  198.51.100.0/24
  203.0.113.0/24
  224.0.0.0/4
  240.0.0.0/4
)

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "Run as root: sudo bash $0 $*" >&2
    exit 1
  fi
}

apply_rules() {
  require_root "$@"
  if ! iptables -L DOCKER-USER -n >/dev/null 2>&1; then
    echo "DOCKER-USER chain not found. Ensure Docker daemon is running first." >&2
    exit 1
  fi

  iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"

  # Allow established/related traffic (return packets from allowed public servers & sandbox)
  iptables -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

  # Allow DNS strictly to Quad9 & Cloudflare malware-blocking resolvers
  for dns in "${ALLOWED_DNS[@]}"; do
    iptables -A "$CHAIN" -d "$dns" -p udp --dport 53 -j ACCEPT
    iptables -A "$CHAIN" -d "$dns" -p tcp --dport 53 -j ACCEPT
  done

  # Drop all private, loopback, link-local/cloud-metadata, CGNAT, and reserved IPv4 destinations
  for cidr in "${BLOCKED_CIDRS[@]}"; do
    iptables -A "$CHAIN" -d "$cidr" -j DROP
  done

  # Allow outbound HTTP/HTTPS only; drop every other port/protocol
  iptables -A "$CHAIN" -p tcp -m multiport --dports 80,443 -j ACCEPT
  iptables -A "$CHAIN" -j DROP

  # Hook into DOCKER-USER at position 1 strictly for egress-proxy subnet
  if ! iptables -C DOCKER-USER -s "$SUBNET" -j "$CHAIN" 2>/dev/null; then
    iptables -I DOCKER-USER 1 -s "$SUBNET" -j "$CHAIN"
  fi

  echo "Applied L3 egress firewall rules for ${SUBNET} in DOCKER-USER -> ${CHAIN}."
}

remove_rules() {
  require_root "$@"
  while iptables -C DOCKER-USER -s "$SUBNET" -j "$CHAIN" 2>/dev/null; do
    iptables -D DOCKER-USER -s "$SUBNET" -j "$CHAIN"
  done
  if iptables -L "$CHAIN" -n >/dev/null 2>&1; then
    iptables -F "$CHAIN"
    iptables -X "$CHAIN"
  fi
  echo "Removed L3 egress firewall rules (${CHAIN})."
}

show_status() {
  require_root "$@"
  echo "=== DOCKER-USER ==="
  iptables -L DOCKER-USER -n -v --line-numbers || true
  echo "=== ${CHAIN} ==="
  iptables -L "$CHAIN" -n -v --line-numbers || echo "(not installed)"
}

install_systemd() {
  require_root "$@"
  apply_rules
  cat >"$UNIT_PATH" <<EOF
[Unit]
Description=Tali Docker egress-proxy L3 firewall (DOCKER-USER)
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/bash ${SCRIPT_PATH}
ExecStop=/bin/bash ${SCRIPT_PATH} --remove

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$UNIT_PATH"
  systemctl daemon-reload
  systemctl enable tali-egress-firewall.service
  echo "Installed and enabled ${UNIT_PATH}."
}

case "${1:-}" in
  --status) show_status ;;
  --remove) remove_rules ;;
  --install-systemd) install_systemd ;;
  "") apply_rules ;;
  *)
    echo "Usage: sudo bash $0 [--install-systemd | --status | --remove]" >&2
    exit 2
    ;;
esac
