#!/usr/bin/env bash
# Live startup check for a built image against a real Chrome: the packaged service must pass its
# TEST_URL self-test before listening, report ready, render a local fixture page, keep a session, stop
# cleanly on SIGTERM, leave Chrome's page targets as they were, and refuse to start when TEST_URL
# fails. Only a fixture served by this script is navigated.
#
#   CHROME_ENDPOINT=http://127.0.0.1:9222 FIXTURE_HOST=172.17.0.1 scripts/live-image.sh IMAGE
#
# CHROME_ENDPOINT must be reachable from the host network (the image runs with --network host and
# binds 127.0.0.1). FIXTURE_HOST is an address of this machine that Chrome can reach; FIXTURE_BIND
# (default FIXTURE_HOST) is where the fixture listens. Env: DOCKER (default "docker"), LIVE_TIMEOUT
# seconds (default 90).
set -euo pipefail

image=${1:?usage: live-image.sh IMAGE}
: "${CHROME_ENDPOINT:?set CHROME_ENDPOINT}" "${FIXTURE_HOST:?set FIXTURE_HOST}"
read -r -a docker <<<"${DOCKER:-docker}"
timeout=${LIVE_TIMEOUT:-90}
name="fsp-live-$$-$RANDOM"
workdir=$(mktemp -d "${TMPDIR:-/tmp}/fsp-live.XXXXXX")
fixture_pid=""
fail() { echo "live: FAIL: $*" >&2; "${docker[@]}" logs "$name" >&2 2>/dev/null || true; exit 1; }
cleanup() {
  "${docker[@]}" rm -f "$name" "$name-bad" >/dev/null 2>&1 || true
  [[ -z "$fixture_pid" ]] || kill "$fixture_pid" 2>/dev/null || true
  rm -rf "$workdir"
}
trap cleanup EXIT

free_port() { bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); console.log(s.port); s.stop(true);'; }
pages() { bun -e 'const r = await fetch(process.argv[1] + "/json/list"); console.log((await r.json()).filter(t => t.type === "page").map(t => t.id).sort().join(","));' "$CHROME_ENDPOINT"; }
# check JSON EXPR MESSAGE: EXPR is JavaScript over `r`, the parsed JSON.
check() { bun -e "const r = JSON.parse(process.argv.at(-1)); if (!($2)) { console.error(JSON.stringify(r).slice(0, 500)); process.exit(1); }" "$1" || fail "$3"; }

# A one-page fixture: a marker and a cookie, so a render and the cookie jar can be checked.
fixture_port=$(free_port)
bun -e '
  Bun.serve({ hostname: process.argv[1], port: Number(process.argv[2]), fetch: req => new URL(req.url).pathname === "/favicon.ico"
    ? new Response(null, { status: 204 })
    : new Response("<!doctype html><title>live fixture</title><p id=\"live\">live image fixture</p>",
      { headers: { "content-type": "text/html", "set-cookie": "live=1; Path=/" } }) });
' "${FIXTURE_BIND:-$FIXTURE_HOST}" "$fixture_port" &
fixture_pid=$!
host=$FIXTURE_HOST
[[ "$host" != *:* ]] || host="[$host]"
fixture="http://$host:$fixture_port"
sleep 0.5

before=$(pages)
port=$(free_port)
"${docker[@]}" run -d --name "$name" --network host -e HOST=127.0.0.1 -e PORT="$port" -e CHROME_ENDPOINT="$CHROME_ENDPOINT" \
  -e TEST_URL="$fixture/ok?token=live-secret" -e LOG_LEVEL=info "$image" >/dev/null
base="http://127.0.0.1:$port"
deadline=$((SECONDS + timeout))
until curl -fsS -m 5 "$base/health" >/dev/null 2>&1; do
  [[ "$("${docker[@]}" inspect -f '{{.State.Running}}' "$name")" == true ]] || fail "container exited during startup"
  ((SECONDS < deadline)) || fail "/health not ready after ${timeout}s"
  sleep 1
done
logs=$("${docker[@]}" logs "$name" 2>&1)
grep -Eq "INFO +Test successful! HTTP 200 from $fixture/ok\?\*\*\* in" <<<"$logs" || fail "no successful TEST_URL self-test before listening"
grep -q "live-secret" <<<"$logs" && fail "TEST_URL query leaked into the log"
[[ "$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$base/ready")" == 200 ]] || fail "/ready is not 200 with Chrome reachable"
check "$(curl -fsS -m 10 "$base/")" "typeof r.userAgent === 'string' && !r.userAgent.includes('HeadlessChrome') && r.version === '3.5.2'" "unexpected / body"
v1() { curl -sS -m 60 -H 'Content-Type: application/json' -d "$1" "$base/v1"; }
check "$(v1 "{\"cmd\":\"request.get\",\"url\":\"$fixture/page\",\"maxTimeout\":30000}")" \
  "r.status === 'ok' && r.solution.response.includes('live image fixture') && r.solution.cookies.some(c => c.name === 'live')" "request.get did not render the fixture"
check "$(v1 '{"cmd":"sessions.create","session":"live"}')" "r.message === 'Session created successfully.'" "sessions.create failed"
check "$(v1 "{\"cmd\":\"request.get\",\"session\":\"live\",\"url\":\"$fixture/s\",\"maxTimeout\":30000}")" "r.status === 'ok'" "session request failed"
check "$(v1 '{"cmd":"sessions.list"}')" "JSON.stringify(r.sessions) === '[\"live\"]'" "sessions.list does not show the session"
"${docker[@]}" stop -t 20 "$name" >/dev/null
[[ "$("${docker[@]}" inspect -f '{{.State.ExitCode}}' "$name")" == 0 ]] || fail "non-zero exit after SIGTERM"
"${docker[@]}" logs "$name" 2>&1 | grep -q "Shutting down" || fail "no clean shutdown"
sleep 0.5
[[ "$(pages)" == "$before" ]] || fail "Chrome's page targets changed (leaked or closed tabs)"

# A failing self-test keeps the service from listening and exits 1.
closed=$(free_port)
code=0
"${docker[@]}" run --name "$name-bad" --network host -e HOST=127.0.0.1 -e PORT="$(free_port)" -e CHROME_ENDPOINT="$CHROME_ENDPOINT" \
  -e TEST_URL="http://127.0.0.1:$closed/" "$image" >"$workdir/bad.log" 2>&1 || code=$?
[[ "$code" == 1 ]] || fail "a failing TEST_URL exited $code, expected 1"
grep -q "TEST_URL self-test failed; not starting." "$workdir/bad.log" || fail "no startup failure message"
grep -q "Listening on" "$workdir/bad.log" && fail "listened despite a failing TEST_URL"
echo "live: OK $image against $CHROME_ENDPOINT"
