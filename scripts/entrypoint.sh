#!/bin/sh
# Pi Roam Tasks container entrypoint: resolves zero-config defaults (public host, API key), installs bundled plugins
# into the Pi's plugin root (task plugin on first start/overwrite; owner-login synced from the image on every start)
# and starts the server in the foreground.
set -eu

DATA_DIR="${PI_DATA_DIR:-/data/pi}"
HOST="${PI_HOST:-0.0.0.0}"
PORT="${PI_PORT:-8799}"
PLUGIN_SRC="/opt/pi-roam/plugins/roam-task"
PLUGIN_DST="$DATA_DIR/plugins/roam-task"
OWNER_PLUGIN_SRC="/opt/pi-roam/plugins/owner-login"
OWNER_PLUGIN_DST="$DATA_DIR/plugins/owner-login"
TASK_KEY_FILE="$DATA_DIR/task-api-key"

is_placeholder_host() {
	case "${1:-}" in
		""|your.domain.or.ip|REPLACE_WITH_HOST) return 0 ;;
	esac
	return 1
}

lower() {
	printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]'
}

mkdir -p "$DATA_DIR/plugins"
chmod go-w "$DATA_DIR" "$DATA_DIR/plugins" 2>/dev/null || true

# Public task host: explicit PI_ROAM_TASK_HOST wins; placeholder/empty tries PI_PUBLIC_HOST's host portion, then
# the machine's public IPv4 (same detection as bootstrap.sh). Caddy independently resolves the same value.
TASK_HOST="${PI_ROAM_TASK_HOST:-}"
if is_placeholder_host "$TASK_HOST"; then
	TASK_HOST=""
	PUBLIC_FIRST="${PI_PUBLIC_HOST:-}"
	PUBLIC_FIRST="${PUBLIC_FIRST%%,*}"
	case "$PUBLIC_FIRST" in
		""|*"://"*|*/*) ;;
		\[*\]:*) TASK_HOST="${PUBLIC_FIRST#\[}" ; TASK_HOST="${TASK_HOST%%\]*}" ;;
		*:*)
			TASK_HOST="${PUBLIC_FIRST%:*}"
			;;
		*) TASK_HOST="$PUBLIC_FIRST" ;;
	esac
	if is_placeholder_host "$TASK_HOST" || [ "$TASK_HOST" = "0.0.0.0" ] || [ "$TASK_HOST" = "localhost" ]; then
		TASK_HOST=""
	fi
fi
if [ -z "$TASK_HOST" ]; then
	TASK_HOST=$(node --input-type=module -e 'const urls = ["https://api.ipify.org", "https://ifconfig.me/ip", "https://ipv4.icanhazip.com"]; for (const url of urls) { try { const r = await fetch(url, { signal: AbortSignal.timeout(4000) }); if (!r.ok) continue; const text = (await r.text()).trim(); const parts = text.split("."); if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) { process.stdout.write(text); process.exit(0); } } catch {} } process.exit(1);' 2>/dev/null || true)
fi
case "$TASK_HOST" in
	""|*:*|*[!A-Za-z0-9.-]*|.*|*.|*-|*-.*|localhost|*.localhost|0.0.0.0)
		echo "pi-roam: PI_ROAM_TASK_HOST 必须是公网域名或 IPv4（不带协议、端口、路径）；无法自动检测时请运行 ./scripts/bootstrap.sh <公网IP或域名>，或在 .env 设置 PI_ROAM_TASK_HOST（当前: '$TASK_HOST'）" >&2
		exit 1
		;;
esac
export PI_ROAM_TASK_HOST="$TASK_HOST"
echo "pi-roam: using public host $PI_ROAM_TASK_HOST"

# Public Host admission: explicit PI_PUBLIC_HOST wins; placeholder/empty derives <PI_ROAM_TASK_HOST>:<PI_PORT>.
PUBLIC_HOST="${PI_PUBLIC_HOST:-}"
case "$PUBLIC_HOST" in
	*your.domain.or.ip*|*REPLACE_WITH*) PUBLIC_HOST="" ;;
esac
if [ -z "$PUBLIC_HOST" ]; then
	case "$PI_ROAM_TASK_HOST" in
		*:*) PUBLIC_HOST="$PI_ROAM_TASK_HOST" ;;
		*) PUBLIC_HOST="$PI_ROAM_TASK_HOST:$PORT" ;;
	esac
fi
export PI_PUBLIC_HOST="$PUBLIC_HOST"

# Auto API key: when no key configuration exists, generate a persistent random key in the data volume and bind it
# to the auto-created default Project/workspace ("auto"). Placeholder keys in .env.example are replaced as well.
AUTO_FLAG=$(lower "${PI_ROAM_TASK_AUTO:-1}")
case "$AUTO_FLAG" in
	0|false|no|off) AUTO_ENABLED=0 ;;
	*) AUTO_ENABLED=1 ;;
esac

ensure_auto_task_key() {
	if [ -f "$TASK_KEY_FILE" ]; then
		AUTO_KEY=$(tr -d '\r\n' < "$TASK_KEY_FILE" || true)
	else
		AUTO_KEY=""
	fi
	if [ "${#AUTO_KEY}" -lt 8 ]; then
		mkdir -p "$DATA_DIR"
		AUTO_KEY=$(node --input-type=module -e 'import { randomBytes } from "node:crypto"; process.stdout.write(randomBytes(24).toString("hex"));')
		(umask 077; printf '%s\n' "$AUTO_KEY" > "$TASK_KEY_FILE")
		chmod 600 "$TASK_KEY_FILE" 2>/dev/null || true
		echo "pi-roam: auto-generated task API key: $AUTO_KEY"
		echo "pi-roam: saved it to $TASK_KEY_FILE (mode 600); call the API with: Authorization: Bearer <key>"
	else
		echo "pi-roam: using auto task API key from $TASK_KEY_FILE"
	fi
}

if [ "$AUTO_ENABLED" = "1" ]; then
	KEYS="${PI_ROAM_TASK_KEYS:-}"
	SINGLE_KEY="${PI_ROAM_TASK_KEY:-}"
	SINGLE_WS="${PI_ROAM_TASK_WORKSPACE:-}"
	if [ -z "$KEYS" ] && [ -z "$SINGLE_KEY" ] && [ -z "$SINGLE_WS" ]; then
		ensure_auto_task_key
		PI_ROAM_TASK_KEYS=$(node --input-type=module -e 'const key = process.argv[1]; process.stdout.write(JSON.stringify([{ name: "default", key, workspace: "auto" }]));' "$AUTO_KEY")
		export PI_ROAM_TASK_KEYS
		unset PI_ROAM_TASK_KEY PI_ROAM_TASK_WORKSPACE || true
	elif [ -n "$KEYS" ] && printf '%s' "$KEYS" | grep -qE 'REPLACE_WITH_RANDOM_API_KEY|REPLACE_WITH_PROJECT_WORKSPACE_ID'; then
		ensure_auto_task_key
		PI_ROAM_TASK_KEYS=$(printf '%s' "$KEYS" | sed -e "s|REPLACE_WITH_RANDOM_API_KEY|$AUTO_KEY|g" -e "s|REPLACE_WITH_PROJECT_WORKSPACE_ID|auto|g")
		export PI_ROAM_TASK_KEYS
	elif [ -z "$KEYS" ] && printf '%s' "$SINGLE_KEY$SINGLE_WS" | grep -qE 'REPLACE_WITH_RANDOM_API_KEY|REPLACE_WITH_PROJECT_WORKSPACE_ID'; then
		ensure_auto_task_key
		case "$SINGLE_KEY" in ""|REPLACE_WITH_RANDOM_API_KEY) export PI_ROAM_TASK_KEY="$AUTO_KEY" ;; esac
		case "$SINGLE_WS" in ""|REPLACE_WITH_PROJECT_WORKSPACE_ID) export PI_ROAM_TASK_WORKSPACE="auto" ;; esac
	fi
fi

if [ ! -d "$PLUGIN_DST" ] || [ "${PI_ROAM_TASK_PLUGIN_OVERWRITE:-0}" = "1" ]; then
	rm -rf "$PLUGIN_DST"
	cp -R "$PLUGIN_SRC" "$PLUGIN_DST"
	chmod -R go-w "$PLUGIN_DST"
	echo "pi-roam: installed plugin into $PLUGIN_DST"
fi

if [ -d "$OWNER_PLUGIN_SRC" ]; then
	rm -rf "$OWNER_PLUGIN_DST"
	cp -R "$OWNER_PLUGIN_SRC" "$OWNER_PLUGIN_DST"
	chmod -R go-w "$OWNER_PLUGIN_DST"
fi

BIN="/opt/pi/apps/roam/src/bin.ts"
if grep -q -- '"public-host"' "$BIN" 2>/dev/null; then
	set -- server --dir "$DATA_DIR" --host "$HOST" --port "$PORT"
	if [ -n "$PUBLIC_HOST" ]; then
		set -- "$@" --public-host "$PUBLIC_HOST"
	fi
else
	# Pi Roam v1.11.0 has no --host/--public-host flags: the source patch reads PI_HOST for the listen address and
	# the roam.task plugin admits PI_PUBLIC_HOST via its Http hosts contribution.
	export PI_HOST="$HOST"
	set -- server --dir "$DATA_DIR" --port "$PORT"
fi

exec node --conditions=source --disable-warning=ExperimentalWarning "$BIN" "$@"
