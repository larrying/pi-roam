#!/bin/sh
# Caddy entrypoint: resolves the public task host (explicit/placeholder .env value, PI_PUBLIC_HOST's host part, or
# the machine's public IPv4), validates it, and starts Caddy with the mounted Caddyfile.
set -eu

is_placeholder_host() {
	case "${1:-}" in
		""|your.domain.or.ip|REPLACE_WITH_HOST) return 0 ;;
	esac
	return 1
}

HOST="${PI_ROAM_TASK_HOST:-}"
if is_placeholder_host "$HOST"; then
	HOST=""
	PUBLIC_FIRST="${PI_PUBLIC_HOST:-}"
	PUBLIC_FIRST="${PUBLIC_FIRST%%,*}"
	case "$PUBLIC_FIRST" in
		""|*"://"*|*/*) ;;
		\[*\]:*) HOST="${PUBLIC_FIRST#\[}"; HOST="${HOST%%\]*}" ;;
		*:*) HOST="${PUBLIC_FIRST%:*}" ;;
		*) HOST="$PUBLIC_FIRST" ;;
	esac
	if is_placeholder_host "$HOST" || [ "$HOST" = "0.0.0.0" ] || [ "$HOST" = "localhost" ]; then
		HOST=""
	fi
fi
if [ -z "$HOST" ]; then
	HOST=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null \
		|| curl -4 -fsS --max-time 5 https://ifconfig.me/ip 2>/dev/null \
		|| curl -4 -fsS --max-time 5 https://ipv4.icanhazip.com 2>/dev/null \
		|| true)
fi
case "$HOST" in
	""|*:*|*[!A-Za-z0-9.-]*|.*|*.|*-|*-.*|localhost|*.localhost|0.0.0.0)
		echo "caddy: PI_ROAM_TASK_HOST 必须是公网域名或 IPv4（不带协议、端口、路径），无法自动检测；请设置 PI_ROAM_TASK_HOST 或运行 ./scripts/bootstrap.sh <host>（当前: '$HOST'）" >&2
		exit 1
		;;
esac
export PI_ROAM_TASK_HOST="$HOST"
echo "caddy: using PI_ROAM_TASK_HOST=$PI_ROAM_TASK_HOST"
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
