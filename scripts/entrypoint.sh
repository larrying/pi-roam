#!/bin/sh
# Pi Roam Tasks container entrypoint: installs the bundled plugin into the Pi's plugin root (first start, or when
# PI_ROAM_TASK_PLUGIN_OVERWRITE=1) and starts the server in the foreground.
set -eu

DATA_DIR="${PI_DATA_DIR:-/data/pi}"
HOST="${PI_HOST:-0.0.0.0}"
PORT="${PI_PORT:-8799}"
PLUGIN_SRC="/opt/pi-roam/plugin"
PLUGIN_DST="$DATA_DIR/plugins/roam-task"

mkdir -p "$DATA_DIR/plugins"
chmod go-w "$DATA_DIR" "$DATA_DIR/plugins" 2>/dev/null || true

if [ ! -d "$PLUGIN_DST" ] || [ "${PI_ROAM_TASK_PLUGIN_OVERWRITE:-0}" = "1" ]; then
	rm -rf "$PLUGIN_DST"
	cp -R "$PLUGIN_SRC" "$PLUGIN_DST"
	chmod -R go-w "$PLUGIN_DST"
	echo "pi-roam: installed plugin into $PLUGIN_DST"
fi

BIN="/opt/pi/apps/roam/src/bin.ts"
if grep -q -- '"public-host"' "$BIN" 2>/dev/null; then
	set -- server --dir "$DATA_DIR" --host "$HOST" --port "$PORT"
	if [ -n "${PI_PUBLIC_HOST:-}" ]; then
		set -- "$@" --public-host "$PI_PUBLIC_HOST"
	fi
else
	# Pi Roam v1.11.0 has no --host/--public-host flags: the source patch reads PI_HOST for the listen address and
	# the roam.task plugin admits PI_PUBLIC_HOST via its Http hosts contribution.
	export PI_HOST="$HOST"
	set -- server --dir "$DATA_DIR" --port "$PORT"
fi

exec node --conditions=source --disable-warning=ExperimentalWarning "$BIN" "$@"
