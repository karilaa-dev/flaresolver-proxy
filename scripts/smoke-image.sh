#!/usr/bin/env bash
# Runtime smoke test for a built image on one platform. No Chrome is needed: the adapter must
# start, serve /health and /, report /ready as 503 with Chrome unreachable, answer /v1, identify
# itself in the X-Adapter header, declare upstream's ports (8191 API, 8192 exporter), run as a
# non-root user with read-only app files, and execute Bun for the expected CPU architecture.
# Live Chrome checks for an image are in scripts/live-image.sh.
#
#   scripts/smoke-image.sh IMAGE [PLATFORM]       # PLATFORM defaults to the image's, e.g. linux/arm64
#
# A foreign PLATFORM needs the Docker host to run that architecture: natively, through binfmt
# emulation the host already has (e.g. docker/setup-qemu-action in CI), or with
# SMOKE_EMULATION=qemu-user. That mode copies a pinned user-mode QEMU binary into a throwaway
# derived image and runs every process in the container through it, so it needs no binfmt
# registration and never changes host configuration. This script never does.
#
# Env: DOCKER (default "docker"; e.g. "sudo -n docker"), SMOKE_TIMEOUT seconds (default 90 native,
#      300 emulated), SMOKE_EMULATION ("" or "qemu-user").
set -euo pipefail

image=${1:?usage: smoke-image.sh IMAGE [PLATFORM]}
platform=${2:-}
read -r -a docker <<<"${DOCKER:-docker}"
emulation=${SMOKE_EMULATION:-}
root=$(cd "$(dirname "$0")/.." && pwd)
want_version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$root/package.json")
# tonistiigi/binfmt is the image docker/setup-qemu-action uses; only its static qemu-* files are copied.
qemu_image=tonistiigi/binfmt@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0
name="fsp-smoke-$$-$RANDOM"
derived=""
fail() { echo "smoke: FAIL: $*" >&2; "${docker[@]}" logs "$name" >&2 2>/dev/null || true; exit 1; }
cleanup() {
  "${docker[@]}" rm -f "$name" >/dev/null 2>&1 || true
  [[ -z "$derived" ]] || "${docker[@]}" rmi -f "$derived" >/dev/null 2>&1 || true
}
trap cleanup EXIT

image_platform=$("${docker[@]}" image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
platform=${platform:-$image_platform}
case "${platform#linux/}" in
  amd64) want_arch=x64 qemu=qemu-x86_64 ;;
  arm64 | arm64/v8) want_arch=arm64 qemu=qemu-aarch64 ;;
  *) echo "smoke: unsupported platform $platform" >&2; exit 2 ;;
esac
[[ "$image_platform" == "${platform%/v8}" ]] || fail "image is $image_platform, expected $platform"
# shellcheck disable=SC2016 # a Go template, not a shell expansion.
ports=$("${docker[@]}" image inspect --format '{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}' "$image")
[[ "$ports" == *"8191/tcp"* && "$ports" == *"8192/tcp"* ]] || fail "image exposes '$ports', expected 8191/tcp and 8192/tcp"

run_image=$image
if [[ -n "$emulation" && "$("${docker[@]}" version -f '{{.Server.Os}}/{{.Server.Arch}}')" == "${platform%/v8}" ]]; then
  echo "smoke: $platform is native on this Docker host; ignoring SMOKE_EMULATION" >&2
  emulation=""
fi
emu=()
bun=(bun)
entrypoint=()
case "$emulation" in
  "") timeout=${SMOKE_TIMEOUT:-90} ;;
  qemu-user)
    timeout=${SMOKE_TIMEOUT:-300}
    derived="fsp-smoke-qemu-$$-$RANDOM:local"
    # BuildKit runs no RUN step here, so the foreign platform needs no emulation to build.
    # shellcheck disable=SC2016 # $BUILDPLATFORM is for BuildKit, not the shell.
    printf 'FROM --platform=$BUILDPLATFORM %s AS qemu\nFROM %s\nCOPY --from=qemu /usr/bin/%s /usr/local/bin/%s\n' \
      "$qemu_image" "$image" "$qemu" "$qemu" \
      | "${docker[@]}" buildx build --builder default --load -q --platform "$platform" -t "$derived" - >/dev/null
    run_image=$derived
    # Without binfmt, the program sees QEMU's argument after the path as its argv[0], so each
    # command names its program twice: qemu-<arch> /bin/sh /bin/sh -c ...
    emu=("/usr/local/bin/$qemu")
    bun=("/usr/local/bin/$qemu" /usr/local/bin/bun /usr/local/bin/bun)
    entrypoint=(--entrypoint "/usr/local/bin/$qemu")
    ;;
  *) echo "smoke: unknown SMOKE_EMULATION=$emulation" >&2; exit 2 ;;
esac
in_container() { "${docker[@]}" exec "$name" "$@"; }
# Run a program in the container, through QEMU when emulating.
run_program() { if [[ -n "$emulation" ]]; then in_container "${emu[@]}" "$1" "$@"; else in_container "$@"; fi; }

# Port 1 on loopback: Chrome is deliberately unreachable.
if [[ -n "$emulation" ]]; then
  "${docker[@]}" run -d --name "$name" --platform "$platform" -p 127.0.0.1::8191 --no-healthcheck \
    -e CHROME_ENDPOINT=http://127.0.0.1:1 "${entrypoint[@]}" "$run_image" \
    /usr/local/bin/bun /usr/local/bin/bun src/server.ts >/dev/null
else
  "${docker[@]}" run -d --name "$name" --platform "$platform" -p 127.0.0.1::8191 \
    -e CHROME_ENDPOINT=http://127.0.0.1:1 "$run_image" >/dev/null
fi
sleep 1
[[ "$("${docker[@]}" inspect -f '{{.State.Running}}' "$name")" == true ]] \
  || fail "container exited at start (no $platform support on this Docker host? see SMOKE_EMULATION)"
port=$("${docker[@]}" port "$name" 8191/tcp | head -n1 | sed 's/.*://')
base="http://127.0.0.1:$port"

deadline=$((SECONDS + timeout))
until curl -fsS -m 5 "$base/health" >/dev/null 2>&1; do
  [[ "$("${docker[@]}" inspect -f '{{.State.Running}}' "$name")" == true ]] || fail "container exited"
  ((SECONDS < deadline)) || fail "/health not ready after ${timeout}s"
  sleep 1
done

arch=$(in_container "${bun[@]}" -e 'console.log(process.arch)')
[[ "$arch" == "$want_arch" ]] || fail "bun reports arch $arch, expected $want_arch"
uid=$(run_program /usr/bin/id -u)
[[ "$uid" != 0 ]] || fail "service runs as root"
# Source and dependencies stay read-only to the service user.
run_program /bin/sh -c '! test -w /app/src/server.ts && ! test -w /app/node_modules' \
  || fail "/app is writable by the service user"

# JSON checks run with the image's own Bun, so the host needs only Docker and curl.
check() {
  in_container "${bun[@]}" -e "const r = JSON.parse(process.argv.at(-1)); if (!($2)) { console.error(JSON.stringify(r)); process.exit(1); }" "$1" \
    || fail "$3"
}
root_json=$(curl -fsS -m 10 "$base/")
check "$root_json" "r.msg === 'FlareSolverr is ready!' && r.version === '3.5.2' && r.userAgent === null" "unexpected / body"
# Default mode adds the adapter object to /; every mode identifies the adapter in X-Adapter.
check "$root_json" "r.adapter?.version === '$want_version'" "adapter version is not $want_version"
header=$(curl -fsS -m 10 -o /dev/null -D - "$base/health" | tr -d '\r' | sed -n 's/^[Xx]-[Aa]dapter: //p')
[[ "$header" == "karakeep-flaresolverr/$want_version" ]] || fail "X-Adapter is '$header', expected karakeep-flaresolverr/$want_version"

ready=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' "$base/ready")
[[ "$ready" == 503 ]] || fail "/ready returned $ready without Chrome, expected 503"

v1=$(curl -sS -m 30 -H 'Content-Type: application/json' -d '{"cmd":"sessions.list"}' "$base/v1")
check "$v1" "r.status === 'ok' && Array.isArray(r.sessions) && r.sessions.length === 0" "sessions.list failed"

echo "smoke: OK $image ($platform${emulation:+ via $emulation}, bun $arch, uid $uid, adapter $want_version)"
