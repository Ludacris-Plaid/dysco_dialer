#!/bin/sh
# Ubuntu with an already active UFW. Separate roles, preview by default.
set -eu
case "${1:-}" in
  media) rules="16384:16484/udp" ;;
  relay) rules="3478/udp 3478/tcp 5349/tcp 49160:49260/udp" ;;
  *) echo "Usage: sh deploy/media-firewall.sh media|relay [--apply]" >&2; exit 2 ;;
esac
case "${2:-}" in
  '') for port in $rules; do echo "ufw allow $port"; done; exit 0 ;;
  --apply) ;;
  *) exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo "Run --apply as root" >&2; exit 1; }
LC_ALL=C ufw status | grep -q '^Status: active' || { echo 'UFW must already be active' >&2; exit 1; }
for port in $rules; do ufw allow "$port"; done
ufw status
