#!/usr/bin/env bash
# Paired conformance run: this adapter and the pinned upstream FlareSolverr v3.5.2 container receive the
# same ordinary-client requests for locally served fixtures and local forward-proxy stubs
# (test/conformance/). The adapter is started once per runtime mode (FLARESOLVERR_STRICT_COMPAT on and
# off) against one shared Chrome and one upstream container. Nothing is published and no third-party
# site is contacted.
#
# Chrome for the adapter, one of:
#   CHROME_ENDPOINT=http://HOST:9222        an existing Chrome (e.g. Karakeep's). Requires FIXTURE_HOST:
#                                           an address of this machine that Chrome can reach.
#   CONFORMANCE_CHROME=container            start the pinned headless-shell image on 127.0.0.1; the
#                                           fixture then defaults to the Docker bridge gateway.
#
# Other env (defaults in brackets):
#   DOCKER ["docker"]                       e.g. "sudo -n docker"
#   CONFORMANCE_MODES ["strict"]            space-separated runtime modes to test: strict, default
#   CONFORMANCE_ADAPTER_IMAGE               test this built image (run with --network host) instead of
#                                           the working tree; also runs scripts/live-image.sh on it first
#   CONFORMANCE_INTEGRATION [0]             1 also runs the live integration suite (working tree) against
#                                           the same Chrome
#   FIXTURE_HOST                            address both browsers use for the fixture
#   FIXTURE_BIND [FIXTURE_HOST]             address the fixture listens on
#   CONFORMANCE_ADAPTER_ENV                 extra space-separated KEY=VALUE for the adapter
#   CONFORMANCE_REPORT_DIR [$workdir]       JSON reports (report-<mode>.json), kept after the run
#   CONFORMANCE_KEEP [0]                    1 leaves the temp dir (logs) in place
#   CONFORMANCE_READY_TIMEOUT [180]         seconds to wait for each service
#   Extra arguments are passed to `bun test`, e.g. -t 'session'.
#
# The upstream container runs on the Docker bridge with its API and metrics ports published on
# 127.0.0.1 only; its Chrome reaches FIXTURE_HOST like any container reaches its host. With a loopback
# FIXTURE_HOST it shares the host network instead (bound to 127.0.0.1) and its exporter stays off,
# because upstream binds the exporter on all interfaces.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
read -r -a docker <<<"${DOCKER:-docker}"
# FlareSolverr v3.5.2, multi-arch index (linux/amd64, arm64, arm/v7, 386).
upstream_image=${CONFORMANCE_UPSTREAM_IMAGE:-ghcr.io/flaresolverr/flaresolverr:v3.5.2@sha256:c80ae007ce2ccdcd217a12426e4f039ef763ff90738c808d38810c3e59323767}
# chrome-headless-shell 158 (Karakeep's Chrome major at the time of pinning), multi-arch index.
chrome_image=${CONFORMANCE_CHROME_IMAGE:-chromedp/headless-shell:158.0.8127.37@sha256:8c574e39f0db5c1d9efe7c472c6e0fcfc1d91ac0be70eb1dead0f2d52cf104cc}
ready_timeout=${CONFORMANCE_READY_TIMEOUT:-180}
# CONFORMANCE_STRICT=0 (older spelling) selects the default mode.
default_modes=strict
[[ "${CONFORMANCE_STRICT:-1}" != 0 ]] || default_modes=default
read -r -a modes <<<"${CONFORMANCE_MODES:-${CONFORMANCE_MODE:-$default_modes}}"
read -r -a adapter_env <<<"${CONFORMANCE_ADAPTER_ENV:-}"
adapter_image=${CONFORMANCE_ADAPTER_IMAGE:-}
(( ${#modes[@]} > 0 )) || { echo "conformance: select at least one mode (strict, default)" >&2; exit 2; }
for mode in "${modes[@]}"; do
  [[ "$mode" == strict || "$mode" == default ]] || { echo "conformance: unknown mode '$mode' (strict, default)" >&2; exit 2; }
done

workdir=$(mktemp -d "${TMPDIR:-/tmp}/fsp-conformance.XXXXXX")
report_dir=${CONFORMANCE_REPORT_DIR:-$workdir}
mkdir -p "$report_dir"
run_id="fsp-conformance-$$"
upstream_name="$run_id-upstream"
chrome_name="$run_id-chrome"
adapter_name=""
adapter_pid=""
started_chrome=0

log() { echo "conformance: $*" >&2; }
stop_adapter() {
  if [[ -n "$adapter_pid" ]]; then kill "$adapter_pid" 2>/dev/null && wait "$adapter_pid" 2>/dev/null || true; fi
  if [[ -n "$adapter_name" ]]; then
    "${docker[@]}" logs "$adapter_name" >>"$workdir/adapter.log" 2>&1 || true
    "${docker[@]}" rm -f "$adapter_name" >/dev/null 2>&1 || true
  fi
  adapter_pid=""
  adapter_name=""
}
cleanup() {
  local status=$?
  stop_adapter
  "${docker[@]}" logs "$upstream_name" >"$workdir/upstream.log" 2>&1 || true
  "${docker[@]}" rm -f "$upstream_name" >/dev/null 2>&1 || true
  if ((started_chrome)); then "${docker[@]}" rm -f "$chrome_name" >/dev/null 2>&1 || true; fi
  if ((status != 0)); then
    log "FAILED (exit $status). Last service log lines:"
    for f in "$workdir"/adapter.log "$workdir"/upstream.log; do
      [[ -s "$f" ]] && { echo "--- $f" >&2; tail -n 25 "$f" >&2; }
    done
  fi
  if [[ "${CONFORMANCE_KEEP:-0}" == 1 || $status -ne 0 || "$report_dir" == "$workdir" ]]; then
    log "logs and reports kept in $workdir"
  else
    rm -rf "$workdir"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

free_port() { bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); console.log(s.port); s.stop(true);'; }

# wait_for NAME URL CHECK [ALIVE]: CHECK is a JS expression over `r` (Response) and `b` (parsed body or null).
wait_for() {
  local name=$1 url=$2 check=$3 deadline=$((SECONDS + ready_timeout))
  until bun -e "const r = await fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }); const b = await r.json().catch(() => null); process.exit(($check) ? 0 : 1);" "$url" >/dev/null 2>&1; do
    ((SECONDS < deadline)) || { log "$name not ready at $url after ${ready_timeout}s"; return 1; }
    [[ -z "${4:-}" ]] || "$4" || { log "$name stopped while starting"; return 1; }
    sleep 2
  done
  log "$name ready at $url"
}
running() { [[ "$("${docker[@]}" inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]]; }
upstream_running() { running "$upstream_name"; }
chrome_running() { running "$chrome_name"; }
adapter_running() { if [[ -n "$adapter_name" ]]; then running "$adapter_name"; else kill -0 "$adapter_pid" 2>/dev/null; fi; }

# ---- Chrome for the adapter --------------------------------------------------------------
if [[ "${CONFORMANCE_CHROME:-}" == container ]]; then
  chrome_port=$(free_port)
  log "starting $chrome_image on 127.0.0.1:$chrome_port"
  "${docker[@]}" run -d --rm --name "$chrome_name" -p "127.0.0.1:$chrome_port:9222" "$chrome_image" >/dev/null
  started_chrome=1
  export CHROME_ENDPOINT="http://127.0.0.1:$chrome_port"
  if [[ -z "${FIXTURE_HOST:-}" ]]; then
    FIXTURE_HOST=$("${docker[@]}" network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
    export FIXTURE_HOST
  fi
  wait_for chrome "$CHROME_ENDPOINT/json/version" 'r.ok && typeof b?.Browser === "string"' chrome_running
elif [[ -z "${CHROME_ENDPOINT:-}" ]]; then
  log "set CHROME_ENDPOINT (an existing Chrome) or CONFORMANCE_CHROME=container"; exit 2
fi
[[ -n "${FIXTURE_HOST:-}" ]] || { log "set FIXTURE_HOST to an address of this host that Chrome can reach"; exit 2; }
export FIXTURE_HOST

# ---- optional self-signed TLS fixture ------------------------------------------------------
if command -v openssl >/dev/null 2>&1; then
  san="IP:$FIXTURE_HOST"
  [[ "$FIXTURE_HOST" =~ ^[0-9.]+$|: ]] || san="DNS:$FIXTURE_HOST"
  if openssl req -x509 -newkey rsa:2048 -keyout "$workdir/tls-key.pem" -out "$workdir/tls-cert.pem" -sha256 -days 1 -nodes \
      -subj "/CN=conformance-fixture" -addext "subjectAltName=$san" >/dev/null 2>&1; then
    export CONFORMANCE_TLS_KEY="$workdir/tls-key.pem" CONFORMANCE_TLS_CERT="$workdir/tls-cert.pem"
  fi
fi

# ---- upstream FlareSolverr ---------------------------------------------------------------
upstream_port=$(free_port)
upstream_env=(-e LOG_LEVEL=info -e TZ=UTC -e LANG=en_US.UTF-8)
if [[ "$FIXTURE_HOST" =~ ^(127\.|::1$|localhost$) ]]; then
  log "starting $upstream_image on the host network at 127.0.0.1:$upstream_port (loopback fixture; exporter off)"
  "${docker[@]}" run -d --name "$upstream_name" --network host --shm-size 1g \
    -e HOST=127.0.0.1 -e PORT="$upstream_port" "${upstream_env[@]}" "$upstream_image" >/dev/null
  unset CONFORMANCE_UPSTREAM_METRICS_URL
else
  upstream_metrics=$(free_port)
  log "starting $upstream_image on 127.0.0.1:$upstream_port (exporter 127.0.0.1:$upstream_metrics)"
  "${docker[@]}" run -d --name "$upstream_name" --shm-size 1g \
    -p "127.0.0.1:$upstream_port:8191" -p "127.0.0.1:$upstream_metrics:8192" \
    -e PROMETHEUS_ENABLED=true "${upstream_env[@]}" "$upstream_image" >/dev/null
  export CONFORMANCE_UPSTREAM_METRICS_URL="http://127.0.0.1:$upstream_metrics"
fi
export CONFORMANCE_UPSTREAM_URL="http://127.0.0.1:$upstream_port"

# ---- live checks that share this Chrome ---------------------------------------------------
if [[ -n "$adapter_image" ]]; then
  log "live startup check of $adapter_image"
  # CHROME_ENDPOINT and FIXTURE_HOST are exported above.
  FIXTURE_BIND="${FIXTURE_BIND:-$FIXTURE_HOST}" scripts/live-image.sh "$adapter_image"
fi
if [[ "${CONFORMANCE_INTEGRATION:-0}" == 1 ]]; then
  log "live integration suite (working tree) against $CHROME_ENDPOINT, fixture on $FIXTURE_HOST"
  INTEGRATION=1 bun test --timeout 60000 ./test/integration.test.ts
fi

wait_for upstream "$CONFORMANCE_UPSTREAM_URL/" 'r.ok && b?.msg === "FlareSolverr is ready!"' upstream_running

# ---- adapter, once per mode ---------------------------------------------------------------
start_adapter() {
  local mode=$1 port metrics
  port=$(free_port)
  metrics=$(free_port)
  local env_args=(HOST=127.0.0.1 PORT="$port" CHROME_ENDPOINT="$CHROME_ENDPOINT" LOG_LEVEL=debug LANG=en_US.UTF-8 TZ=UTC
    PROMETHEUS_ENABLED=true PROMETHEUS_HOST=127.0.0.1 PROMETHEUS_PORT="$metrics" "${adapter_env[@]}")
  if [[ "$mode" == strict ]]; then
    env_args+=(FLARESOLVERR_STRICT_COMPAT=true)
  else
    env_args+=(FLARESOLVERR_STRICT_COMPAT=false)
  fi
  echo "=== adapter ($mode mode)" >>"$workdir/adapter.log"
  if [[ -n "$adapter_image" ]]; then
    adapter_name="$run_id-adapter-$mode"
    local docker_env=()
    for kv in "${env_args[@]}"; do docker_env+=(-e "$kv"); done
    log "starting $adapter_image ($mode mode) on 127.0.0.1:$port"
    "${docker[@]}" run -d --name "$adapter_name" --network host "${docker_env[@]}" "$adapter_image" >/dev/null
  else
    log "starting adapter from the working tree ($mode mode) on 127.0.0.1:$port"
    env "${env_args[@]}" bun src/server.ts >>"$workdir/adapter.log" 2>&1 &
    adapter_pid=$!
  fi
  export CONFORMANCE_ADAPTER_URL="http://127.0.0.1:$port" CONFORMANCE_ADAPTER_METRICS_URL="http://127.0.0.1:$metrics"
  [[ -n "${CONFORMANCE_UPSTREAM_METRICS_URL:-}" ]] || unset CONFORMANCE_ADAPTER_METRICS_URL
  wait_for "adapter ($mode)" "$CONFORMANCE_ADAPTER_URL/ready" 'r.ok' adapter_running
}

for mode in "${modes[@]}"; do
  start_adapter "$mode"
  report="$report_dir/report-$mode.json"
  log "$mode mode: fixture on $FIXTURE_HOST, report $report"
  CONFORMANCE=1 CONFORMANCE_MODE="$mode" CONFORMANCE_REPORT="$report" \
    bun test --timeout 200000 ./test/conformance/conformance.test.ts "$@"
  stop_adapter
done
log "passed: ${modes[*]}${adapter_image:+ (image $adapter_image)}"
