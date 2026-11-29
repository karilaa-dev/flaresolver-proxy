#!/usr/bin/env bash
# Paired conformance run: this adapter (from the working tree, strict mode by default) and the
# pinned upstream FlareSolverr v3.5.2 container receive the same ordinary-client requests for
# locally served fixtures (test/conformance/). Nothing is published and no third-party site is used.
#
# Chrome for the adapter, one of:
#   CHROME_ENDPOINT=http://HOST:9222        an existing Chrome (e.g. Karakeep's). Requires FIXTURE_HOST:
#                                           an address of this machine that Chrome can reach.
#   CONFORMANCE_CHROME=container            start the pinned headless-shell image on 127.0.0.1; the
#                                           fixture then defaults to the Docker bridge gateway.
#
# Other env (defaults in brackets):
#   DOCKER ["docker"]                       e.g. "sudo -n docker"
#   FIXTURE_HOST                            address both browsers use for the fixture
#   FIXTURE_BIND [FIXTURE_HOST]             address the fixture listens on
#   CONFORMANCE_ADAPTER_ENV ["FLARESOLVERR_STRICT_COMPAT=true"]  space-separated KEY=VALUE for the adapter
#   CONFORMANCE_STRICT [1]                  0 compares only the core projections
#   CONFORMANCE_ADAPTER_URL                 test an already running adapter instead of starting one
#   CONFORMANCE_REPORT [$workdir/report.json]  JSON of every observation, kept after the run
#   CONFORMANCE_KEEP [0]                    1 leaves the temp dir (logs) in place
#   CONFORMANCE_READY_TIMEOUT [180]         seconds to wait for each service
#   Extra arguments are passed to `bun test`, e.g. -t 'session'.
#
# The upstream container uses host networking (bound to 127.0.0.1 on a free port), so it reaches the
# fixture exactly as this host does and needs no published ports.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
read -r -a docker <<<"${DOCKER:-docker}"
# FlareSolverr v3.5.2, multi-arch index (linux/amd64, arm64, arm/v7, 386).
upstream_image=${CONFORMANCE_UPSTREAM_IMAGE:-ghcr.io/flaresolverr/flaresolverr:v3.5.2@sha256:c80ae007ce2ccdcd217a12426e4f039ef763ff90738c808d38810c3e59323767}
# chrome-headless-shell 158 (Karakeep's Chrome major at the time of pinning), multi-arch index.
chrome_image=${CONFORMANCE_CHROME_IMAGE:-chromedp/headless-shell:158.0.8127.37@sha256:8c574e39f0db5c1d9efe7c472c6e0fcfc1d91ac0be70eb1dead0f2d52cf104cc}
ready_timeout=${CONFORMANCE_READY_TIMEOUT:-180}
read -r -a adapter_env <<<"${CONFORMANCE_ADAPTER_ENV-FLARESOLVERR_STRICT_COMPAT=true}"

workdir=$(mktemp -d "${TMPDIR:-/tmp}/fsp-conformance.XXXXXX")
run_id="fsp-conformance-$$"
upstream_name="$run_id-upstream"
chrome_name="$run_id-chrome"
adapter_pid=""
started_chrome=0

log() { echo "conformance: $*" >&2; }
cleanup() {
  local status=$?
  if [[ -n "$adapter_pid" ]]; then kill "$adapter_pid" 2>/dev/null && wait "$adapter_pid" 2>/dev/null || true; fi
  "${docker[@]}" logs "$upstream_name" >"$workdir/upstream.log" 2>&1 || true
  "${docker[@]}" rm -f "$upstream_name" >/dev/null 2>&1 || true
  if ((started_chrome)); then "${docker[@]}" rm -f "$chrome_name" >/dev/null 2>&1 || true; fi
  if ((status != 0)); then
    log "FAILED (exit $status). Last service log lines:"
    for f in "$workdir"/adapter.log "$workdir"/upstream.log; do
      [[ -s "$f" ]] && { echo "--- $f" >&2; tail -n 25 "$f" >&2; }
    done
  fi
  if [[ "${CONFORMANCE_KEEP:-0}" == 1 || $status -ne 0 ]]; then log "logs kept in $workdir"; else rm -rf "$workdir"; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

free_port() { bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); console.log(s.port); s.stop(true);'; }

# wait_for NAME URL CHECK: CHECK is a JS expression over `r` (Response) and `b` (parsed body or null).
wait_for() {
  local name=$1 url=$2 check=$3 deadline=$((SECONDS + ready_timeout))
  until bun -e "const r = await fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }); const b = await r.json().catch(() => null); process.exit(($check) ? 0 : 1);" "$url" >/dev/null 2>&1; do
    ((SECONDS < deadline)) || { log "$name not ready at $url after ${ready_timeout}s"; return 1; }
    [[ -z "${4:-}" ]] || "$4" || { log "$name stopped while starting"; return 1; }
    sleep 2
  done
  log "$name ready at $url"
}
upstream_running() { [[ "$("${docker[@]}" inspect -f '{{.State.Running}}' "$upstream_name" 2>/dev/null)" == true ]]; }
chrome_running() { [[ "$("${docker[@]}" inspect -f '{{.State.Running}}' "$chrome_name" 2>/dev/null)" == true ]]; }
adapter_running() { kill -0 "$adapter_pid" 2>/dev/null; }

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
elif [[ -z "${CHROME_ENDPOINT:-}" && -z "${CONFORMANCE_ADAPTER_URL:-}" ]]; then
  log "set CHROME_ENDPOINT (an existing Chrome) or CONFORMANCE_CHROME=container"; exit 2
fi
[[ -n "${FIXTURE_HOST:-}" ]] || { log "set FIXTURE_HOST to an address of this host that Chrome can reach"; exit 2; }
export FIXTURE_HOST

# ---- upstream FlareSolverr ---------------------------------------------------------------
upstream_port=$(free_port)
log "starting $upstream_image on 127.0.0.1:$upstream_port"
"${docker[@]}" run -d --name "$upstream_name" --network host --shm-size 1g \
  -e HOST=127.0.0.1 -e PORT="$upstream_port" -e LOG_LEVEL=info -e TZ=UTC -e LANG=en_US.UTF-8 \
  "$upstream_image" >/dev/null
export CONFORMANCE_UPSTREAM_URL="http://127.0.0.1:$upstream_port"

# ---- adapter ------------------------------------------------------------------------------
if [[ -z "${CONFORMANCE_ADAPTER_URL:-}" ]]; then
  adapter_port=$(free_port)
  log "starting adapter on 127.0.0.1:$adapter_port with ${adapter_env[*]:-(no extra env)}"
  env HOST=127.0.0.1 PORT="$adapter_port" CHROME_ENDPOINT="$CHROME_ENDPOINT" PROMETHEUS_ENABLED=false LOG_LEVEL=debug \
    "${adapter_env[@]}" bun src/server.ts >"$workdir/adapter.log" 2>&1 &
  adapter_pid=$!
  export CONFORMANCE_ADAPTER_URL="http://127.0.0.1:$adapter_port"
  wait_for adapter "$CONFORMANCE_ADAPTER_URL/ready" 'r.ok' adapter_running
else
  wait_for adapter "$CONFORMANCE_ADAPTER_URL/" 'r.ok'
fi
wait_for upstream "$CONFORMANCE_UPSTREAM_URL/" 'r.ok && b?.msg === "FlareSolverr is ready!"' upstream_running

export CONFORMANCE=1 CONFORMANCE_STRICT="${CONFORMANCE_STRICT:-1}" CONFORMANCE_REPORT="${CONFORMANCE_REPORT:-$workdir/report.json}"
log "fixture on $FIXTURE_HOST, strict=$CONFORMANCE_STRICT, report $CONFORMANCE_REPORT"
[[ "$CONFORMANCE_REPORT" != "$workdir"/* ]] || CONFORMANCE_KEEP=1
bun test --timeout 200000 ./test/conformance/conformance.test.ts "$@"
