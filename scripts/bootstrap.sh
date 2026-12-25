#!/bin/sh
# Prepare a fresh Pi Roam Tasks deployment.
#
# Usage: ./scripts/bootstrap.sh [public-domain-or-IP]
#
# - copies .env.example to .env (never overwrites an existing .env)
# - sets PI_ROAM_TASK_HOST (argument, existing value, or detected public IPv4)
# - replaces placeholder API keys with a fresh random key if still present
# - creates ./work and makes it writable by container uid 10001
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ENV_FILE="$ROOT/.env"
umask 077

HOST="${1:-}"
case "$HOST" in
	http://*|https://*)
		echo "错误: 请直接传域名或 IP，不要带 http:// 或 https:// 前缀" >&2
		exit 2
		;;
esac
if [ -z "$HOST" ] && [ -f "$ENV_FILE" ]; then
	HOST=$(sed -n 's/^PI_ROAM_TASK_HOST=//p' "$ENV_FILE" | tail -n 1)
	case "$HOST" in
		your.domain.or.ip) HOST="" ;;
	esac
fi
if [ -z "$HOST" ]; then
	HOST=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null \
		|| curl -4 -fsS --max-time 5 https://ifconfig.me/ip 2>/dev/null \
		|| curl -4 -fsS --max-time 5 https://ipv4.icanhazip.com 2>/dev/null \
		|| true)
fi
if [ -z "$HOST" ]; then
	echo "错误: 无法自动检测公网 IP；请传参: ./scripts/bootstrap.sh <公网IP或域名>" >&2
	exit 2
fi
case "$HOST" in
	""|*:*|*[!A-Za-z0-9.-]*|.*|*.|*-|*-.*)
		echo "错误: PI_ROAM_TASK_HOST 必须是域名或 IPv4（不带协议、端口、路径），当前值: $HOST" >&2
		exit 2
		;;
esac
case "$HOST" in
	localhost|*.localhost)
		echo "错误: PI_ROAM_TASK_HOST 不能是 localhost；远程访问需要公网 IP 或域名" >&2
		exit 2
		;;
esac

if [ ! -f "$ENV_FILE" ]; then
	cp "$ROOT/.env.example" "$ENV_FILE"
fi
chmod 600 "$ENV_FILE"

OLD_HOST=$(sed -n 's/^PI_ROAM_TASK_HOST=//p' "$ENV_FILE" | tail -n 1 || true)

write_env() {
	key="$1"
	value="$2"
	tmp=$(mktemp "$ROOT/.env.XXXXXX")
	awk -v key="$key" -v value="$value" '
		BEGIN { done = 0 }
		$0 ~ "^" key "=" { print key "=" value; done = 1; next }
		{ print }
		END { if (!done) print key "=" value }
	' "$ENV_FILE" > "$tmp"
	mv "$tmp" "$ENV_FILE"
	chmod 600 "$ENV_FILE"
}

write_env PI_ROAM_TASK_HOST "$HOST"

# If an old bootstrap-generated PI_PUBLIC_HOST points at the previous host, keep it in sync.
if grep -q '^PI_PUBLIC_HOST=' "$ENV_FILE"; then
	PUBLIC_HOST=$(sed -n 's/^PI_PUBLIC_HOST=//p' "$ENV_FILE" | tail -n 1)
	PORT=$(sed -n 's/^PI_PORT=//p' "$ENV_FILE" | tail -n 1)
	PORT=${PORT:-8799}
	if [ -n "$OLD_HOST" ] && [ "$OLD_HOST" != "$HOST" ]; then
		case "$PUBLIC_HOST" in
			"$OLD_HOST"|"$OLD_HOST:$PORT"|"$OLD_HOST:8799")
				write_env PI_PUBLIC_HOST "$HOST:$PORT"
				;;
		esac
	fi
fi

if grep -qE 'REPLACE_WITH_RANDOM_API_KEY|change-me-crm-secret' "$ENV_FILE"; then
	KEY=$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))' 2>/dev/null \
		|| openssl rand -hex 24 2>/dev/null \
		|| true)
	if [ -z "$KEY" ]; then
		echo "错误: 无法生成随机 API key（需要 node 或 openssl）" >&2
		exit 1
	fi
	tmp=$(mktemp "$ROOT/.env.XXXXXX")
	sed -e "s/REPLACE_WITH_RANDOM_API_KEY/$KEY/g" -e "s/change-me-crm-secret/$KEY/g" "$ENV_FILE" > "$tmp"
	mv "$tmp" "$ENV_FILE"
	chmod 600 "$ENV_FILE"
	echo "已生成随机 API key: $KEY"
	echo "（已写入 .env；调用 API 时请妥善保存，勿提交到 Git）"
fi

mkdir -p "$ROOT/work"
chmod 0775 "$ROOT/work" 2>/dev/null || true
if [ "$(id -u)" -eq 0 ]; then
	chown -R 10001:10001 "$ROOT/work"
elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
	sudo chown -R 10001:10001 "$ROOT/work"
else
	chmod -R a+rwX "$ROOT/work" || true
	echo "提示: 当前用户无法 chown ./work 给 uid 10001，已尽量放开写权限；如任务执行报权限错误，请运行: sudo chown -R 10001:10001 ./work" >&2
fi

cat <<EOF

初始化完成（.env 权限 600）。接下来：
  docker compose up -d --build
  docker compose ps
  docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
  # 然后打开: https://$HOST:8799/login

请确保云安全组/防火墙开放 80/tcp（证书签发与续期）和 8799/tcp（HTTPS）。
默认 key 的 workspace=auto 会自动创建 Project Tasks（/workspace），无需手动填 workspace id；
如需改用已有 Project，再把其 workspace id 填到 .env 的 PI_ROAM_TASK_KEYS[].workspace 并重启。
EOF
