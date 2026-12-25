#!/usr/bin/env bash
# End-to-end review runner for pi-roam (test-only; requires Docker + /home/cyl/pi-1.11.0.tar.gz for local builds).
# Usage:
#   scripts/test/run-review.sh                # reuse existing pi-roam-review:latest image if present
#   REBUILD=1 scripts/test/run-review.sh      # rebuild image from PI_SOURCE_TAR (default /home/cyl/pi-1.11.0.tar.gz)
# Logs are written to docs/review-results/ (kept in the repository as verification artifacts).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
IMAGE="${IMAGE:-pi-roam-review:latest}"
TAR="${PI_SOURCE_TAR:-/home/cyl/pi-1.11.0.tar.gz}"
RESULTS="$ROOT/docs/review-results"
NET=pi-review-net
DATA_VOL=pi-review-data
CONTAINER=pi-review
SETUP_CONTAINER=pi-review-setup
CB_CONTAINER=cb
mkdir -p "$RESULTS"

cleanup() {
	docker rm -f "$CONTAINER" "$SETUP_CONTAINER" "$CB_CONTAINER" >/dev/null 2>&1 || true
	docker volume rm "$DATA_VOL" >/dev/null 2>&1 || true
	docker network rm "$NET" >/dev/null 2>&1 || true
}
if [ "${KEEP_ENV:-0}" != "1" ]; then trap cleanup EXIT; fi

run_logged() {
	name=$1
	shift
	echo "== $name"
	if "$@" >"$RESULTS/$name.log" 2>&1; then
		grep -E "SUMMARY|FAIL" "$RESULTS/$name.log" | tail -5 || true
	else
		code=$?
		echo "FAILED: $name (exit $code) — log: $RESULTS/$name.log"
		tail -40 "$RESULTS/$name.log" || true
		exit "$code"
	fi
}

# ---------- build image (from local tar) ----------
if [ "${REBUILD:-0}" = "1" ] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
	[ -f "$TAR" ] || { echo "missing source tar $TAR (set PI_SOURCE_TAR)" >&2; exit 1; }
	TMP="$(mktemp -d /tmp/pi-review-ctx.XXXXXX)"
	mkdir -p "$TMP/src"
	tar xzf "$TAR" -C "$TMP/src" --strip-components=1
	cp -al "$TMP/src" "$TMP/pi"
	mkdir -p "$TMP/plugins"
	cp -a "$ROOT/plugins/roam-task" "$TMP/plugins/roam-task"
	cp -a "$ROOT/plugins/owner-login" "$TMP/plugins/owner-login"
	cp -a "$ROOT/scripts" "$TMP/scripts"
	python3 - "$ROOT/Dockerfile" "$TMP/Dockerfile" <<'PY'
import sys
s=open(sys.argv[1]).read()
old='''# Shallow clone of the pinned ref; pass a commit/tag in PI_REF for reproducible builds.
RUN git clone --depth 1 --branch "${PI_REF}" "${PI_REPO}" . \\
	|| (git clone "${PI_REPO}" . && git checkout "${PI_REF}")'''
assert old in s, "clone block not found in Dockerfile"
open(sys.argv[2],'w').write(s.replace(old,'COPY pi /opt/pi'))
PY
	echo "== build-image"
	if ! docker build --progress=plain -t "$IMAGE" "$TMP" >"$RESULTS/build-image.log" 2>&1; then
		echo "FAILED: build-image"; tail -40 "$RESULTS/build-image.log"; exit 1
	fi
	docker run --rm -v "$TMP:/x" --user root node:26-bookworm-slim rm -rf /x >/dev/null 2>&1 || true
	rm -rf "$TMP"
fi

# ---------- network + mock services + data volume ----------
docker rm -f "$CONTAINER" "$SETUP_CONTAINER" "$CB_CONTAINER" >/dev/null 2>&1 || true
docker network rm "$NET" >/dev/null 2>&1 || true
docker volume rm "$DATA_VOL" >/dev/null 2>&1 || true
docker network create "$NET" >/dev/null
docker volume create "$DATA_VOL" >/dev/null
docker run -d --name "$CB_CONTAINER" --network "$NET" --network-alias callback -p 19090:19090 \
	-v "$ROOT/scripts/test/mock-services.mjs:/app/mock-services.mjs:ro" \
	node:26-bookworm-slim node /app/mock-services.mjs >/dev/null
for i in $(seq 1 30); do
	sleep 0.2
	curl -sf -m 2 http://127.0.0.1:19090/_events >/dev/null 2>&1 && break
done
docker run --rm --user root -v "$DATA_VOL:/data" \
	-v "$ROOT/scripts/test/setup-helper:/helper:ro" \
	-v "$ROOT/scripts/test/fixtures/models.json:/models.json:ro" \
	node:26-bookworm-slim sh -c \
	'mkdir -p /data/pi/plugins && cp -R /helper /data/pi/plugins/test-setup && cp /models.json /data/pi/models.json && chown -R 10001:10001 /data'

wait_health() {
	for i in $(seq 1 80); do
		sleep 0.25
		code=$(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:18799/x/roam.task/v1/health -H 'Host: tasks.internal' 2>/dev/null || true)
		[ "$code" = "200" ] && return 0
	done
	return 1
}

# ---------- create test Project workspaces through setup helper ----------
docker run -d --name "$SETUP_CONTAINER" --network "$NET" -p 18799:8799 -v "$DATA_VOL:/data" \
	-v "$ROOT/plugins/roam-task:/opt/pi-roam/plugins/roam-task:ro" \
	-e PI_PUBLIC_HOST=tasks.internal -e PI_ROAM_TASK_PLUGIN_OVERWRITE=1 \
	-e PI_ROAM_TASK_POLL_MS=250 -e PI_ROAM_TASK_IDLE_FAIL_MS=3000 \
	-e 'PI_ROAM_TASK_KEYS=[{"name":"setup","key":"setup-secret-123","workspace":"ws-placeholder"}]' \
	"$IMAGE" >/dev/null
wait_health || { echo "setup container not healthy"; docker logs "$SETUP_CONTAINER" | tail -20; exit 1; }
# The owner's initial workspace access is created lazily just after the first start; wait briefly before making Projects.
sleep 2
STATE=$(curl -s -m 10 http://127.0.0.1:18799/x/test.setup/state -H 'Host: tasks.internal')
project() {
	name=$1
	for i in $(seq 1 20); do
		body=$(curl -s -m 15 -X POST http://127.0.0.1:18799/x/test.setup/project -H 'Host: tasks.internal' -H 'Content-Type: application/json' -d '{"name":"'"$name"'","folder":"/tmp"}')
		case "$body" in
			\{*) echo "$body"; return 0 ;;
		esac
		sleep 0.5
	done
	echo "$body"; return 1
}
PA=$(project "Project A")
PB=$(project "Project B")
for pair in "STATE:$STATE" "PA:$PA" "PB:$PB"; do
	case "${pair#*:}" in
		\{*) ;;
		*) echo "setup helper failed: ${pair%%:*} => ${pair#*:}"; docker logs "$SETUP_CONTAINER" | tail -30; exit 1 ;;
	esac
done
node - "$STATE" "$PA" "$PB" <<'NODE' >/tmp/review-projects.json
const fs=require('fs');
const [state,a,b]=process.argv.slice(2).map(JSON.parse);
fs.writeFileSync(1, JSON.stringify({A:a.workspace,B:b.workspace,P:state.providerId}));
NODE
A=$(node -e 'console.log(require("/tmp/review-projects.json").A)')
B=$(node -e 'console.log(require("/tmp/review-projects.json").B)')
P=$(node -e 'console.log(require("/tmp/review-projects.json").P)')
docker rm -f "$SETUP_CONTAINER" >/dev/null 2>&1 || true

MULTI_KEYS='[{"name":"crm","key":"crm-secret-123","workspace":"'"$A"'","callbackUrl":"http://callback:19090/hook/crm"},{"name":"ops","key":"ops-secret-123","workspace":"'"$B"'"},{"name":"bad","key":"bad-secret-123","workspace":"ws-missing","callbackUrl":"http://callback:19090/hook/bad"},{"name":"dead","key":"dead-secret-123","workspace":"ws-missing","callbackUrl":"http://callback:19090/hook/dead"},{"name":"limited","key":"limited-secret-123","workspace":"'"$A"'","requestsPerMinute":3}]'

start_multi() {
	docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$CONTAINER" --network "$NET" -p 18799:8799 -v "$DATA_VOL:/data" \
		-v "$ROOT/plugins/roam-task:/opt/pi-roam/plugins/roam-task:ro" \
		-e PI_PUBLIC_HOST=tasks.internal -e PI_ROAM_TASK_PLUGIN_OVERWRITE=1 \
		-e PI_ROAM_TASK_POLL_MS=250 -e PI_ROAM_TASK_MAX_ACTIVE=1 -e PI_ROAM_TASK_MAX_PENDING=3 \
		-e PI_ROAM_TASK_CALLBACK_BACKOFF_MS=500 -e PI_ROAM_TASK_IDLE_FAIL_MS=3000 \
		-e PI_ROAM_TASK_KEYS="$MULTI_KEYS" "$IMAGE" >/dev/null
	wait_health || { echo "pi-review not healthy"; docker logs "$CONTAINER" | tail -30; exit 1; }
}

start_multi
run_logged api-A env RUN_ID=finalA node "$ROOT/scripts/test/api-test.mjs"
start_multi
run_logged api-B env RUN_ID=finalB node "$ROOT/scripts/test/api-test.mjs"
start_multi
run_logged race-test1 node "$ROOT/scripts/test/race-test.mjs"
start_multi
run_logged race-test2 node "$ROOT/scripts/test/race-test.mjs"
start_multi
run_logged restart-persistence node "$ROOT/scripts/test/restart-test.mjs"
run_logged compat-test env PI_CONTAINER="$CONTAINER" node "$ROOT/scripts/test/compat-test.mjs"
run_logged container-checks env IMAGE="$IMAGE" PI_CONTAINER="$CONTAINER" node "$ROOT/scripts/test/container-checks.mjs"

# ---------- single-key / structured=off / maxActive=0 config mode ----------
start_single() {
	docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$CONTAINER" --network "$NET" -p 18799:8799 -v "$DATA_VOL:/data" \
		-v "$ROOT/plugins/roam-task:/opt/pi-roam/plugins/roam-task:ro" \
		-e PI_PUBLIC_HOST=tasks.internal -e PI_ROAM_TASK_PLUGIN_OVERWRITE=1 \
		-e PI_ROAM_TASK_POLL_MS=250 -e PI_ROAM_TASK_MAX_ACTIVE=0 -e PI_ROAM_TASK_IDLE_FAIL_MS=3000 \
		-e PI_ROAM_TASK_STRUCTURED=off \
		-e PI_ROAM_TASK_KEY=single-secret-123 -e PI_ROAM_TASK_WORKSPACE="$A" \
		-e PI_ROAM_TASK_NAME=single -e PI_ROAM_TASK_CALLBACK_URL=http://callback:19090/hook/single \
		"$IMAGE" >/dev/null
	wait_health || { echo "single container not healthy"; docker logs "$CONTAINER" | tail -30; exit 1; }
}
start_single
run_logged config-single env RUN_ID=singlefinal node "$ROOT/scripts/test/config-test.mjs" single

# ---------- invalid / edge configuration scenarios ----------
run_scenario() {
	name=$1
	shift
	docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$CONTAINER" --network "$NET" -p 18799:8799 -v "$DATA_VOL:/data" \
		-v "$ROOT/plugins/roam-task:/opt/pi-roam/plugins/roam-task:ro" \
		-e PI_PUBLIC_HOST=tasks.internal -e PI_ROAM_TASK_PLUGIN_OVERWRITE=1 \
		-e PI_ROAM_TASK_POLL_MS=250 \
		"$@" "$IMAGE" >/dev/null
	if ! wait_health; then echo "scenario $name container not healthy"; docker logs "$CONTAINER" | tail -30; exit 1; fi
	run_logged "config-$name" node "$ROOT/scripts/test/config-scenarios.mjs" "$name"
}

run_scenario dup \
	-e 'PI_ROAM_TASK_KEYS=[{"name":"dup","key":"dup-secret-111","workspace":"'"$A"'","callbackUrl":"http://callback:19090/hook/first"},{"name":"dup","key":"dup-secret-222","workspace":"'"$B"'","callbackUrl":"http://callback:19090/hook/second"}]'
run_scenario maxactive -e 'PI_ROAM_TASK_MAX_ACTIVE= ' -e 'PI_ROAM_TASK_KEYS=[{"name":"ops","key":"ops-secret-123","workspace":"'"$B"'"}]'
run_scenario idlefailws -e 'PI_ROAM_TASK_IDLE_FAIL_MS= ' -e 'PI_ROAM_TASK_KEYS=[{"name":"crm","key":"crm-secret-123","workspace":"'"$A"'"}]'
run_scenario idlefail0 -e PI_ROAM_TASK_IDLE_FAIL_MS=0 -e 'PI_ROAM_TASK_KEYS=[{"name":"crm","key":"crm-secret-123","workspace":"'"$A"'"}]'
run_scenario badmodel -e 'PI_ROAM_TASK_KEYS=[{"name":"badm","key":"badm-secret-123","workspace":"'"$A"'","model":{"provider":"'"$P"'","model":"mock-model","thinking":"bogus"}},{"name":"good","key":"good-secret-123","workspace":"'"$A"'"}]'
run_scenario short -e PI_ROAM_TASK_KEY=short -e PI_ROAM_TASK_WORKSPACE="$A"
run_scenario wskey -e 'PI_ROAM_TASK_KEY=        ' -e PI_ROAM_TASK_WORKSPACE="$A"
run_scenario singlebadcb -e PI_ROAM_TASK_KEY=valid-single-123 -e PI_ROAM_TASK_WORKSPACE="$A" -e PI_ROAM_TASK_CALLBACK_URL=ftp://bad
run_scenario singlebadmodel -e PI_ROAM_TASK_KEY=valid-single-123 -e PI_ROAM_TASK_WORKSPACE="$A" -e 'PI_ROAM_TASK_MODEL={"provider":"x","model":"y","thinking":"bogus"}'

# ---------- static checks ----------
echo "== static checks"
if docker build --check . >"$RESULTS/build-check.log" 2>&1; then echo "build-check ok"; else echo "FAILED build-check"; cat "$RESULTS/build-check.log"; exit 1; fi
sh -n scripts/entrypoint.sh >>"$RESULTS/build-check.log" 2>&1
node --check scripts/compat-v1.11.0.mjs >>"$RESULTS/build-check.log" 2>&1
for f in scripts/test/*.mjs; do node --check "$f" >>"$RESULTS/build-check.log" 2>&1; done
TMP_PLUGIN="$(mktemp -d /tmp/pi-plugin-check.XXXXXX)"
cp -a plugins/roam-task "$TMP_PLUGIN/plugin"
if docker run --rm -v "$TMP_PLUGIN/plugin:/work" -w /work node:26-bookworm-slim sh -c \
	'npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmmirror.com >/tmp/npm.log 2>&1 && npm run check' >"$RESULTS/plugin-check.log" 2>&1; then
	echo "plugin-check ok"
else
	echo "FAILED plugin-check"; tail -40 "$RESULTS/plugin-check.log"; docker run --rm -v "$TMP_PLUGIN:/x" --user root node:26-bookworm-slim rm -rf /x >/dev/null 2>&1 || true; exit 1
fi
docker run --rm -v "$TMP_PLUGIN:/x" --user root node:26-bookworm-slim rm -rf /x >/dev/null 2>&1 || true
rm -rf "$TMP_PLUGIN"

echo "ALL REVIEW TESTS PASSED (logs: $RESULTS)"
