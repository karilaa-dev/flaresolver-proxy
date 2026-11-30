# syntax=docker/dockerfile:1
# Bun 1.4.3 wrote bun.lock and runs the test suite locally; keep the image on the same runtime.
# Digest: multi-arch index for oven/bun:1.4.3-slim (Debian trixie; linux/amd64 and linux/arm64).
# Bump tag and digest together.
ARG BUN_IMAGE=oven/bun:1.4.3-slim@sha256:14a223fa35747ec728bce300ef85888bc5f7958164d15bbba6a54b22b52a3288
#
# Multi-platform: every RUN executes on the build machine's platform ($BUILDPLATFORM), so an
# arm64 image builds on an amd64 runner without emulation. This is sound because the production
# dependency (playwright-core) is pure JavaScript and installed with --ignore-scripts; only the
# runtime stage is per-$TARGETPLATFORM, and it only copies files onto that platform's Bun image.

# --- Production dependencies only -------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts \
 # Guard the cross-platform copy above: fail if a native addon ever enters production deps.
 && if find node_modules -name '*.node' | grep -q .; then \
      echo 'native addon in production node_modules; build deps per target platform' >&2; exit 1; fi

# --- Typecheck and unit tests (no Chrome needed). CI builds this target before pushing. ---
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS test
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN bun run typecheck && bun run test

# --- Runtime ---------------------------------------------------------------------------
FROM ${BUN_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8191
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root package.json bun.lock ./
COPY --chown=root:root src ./src
# Files stay root-owned and read-only to the service user.
USER bun
# 8191: the API. 8192: the optional Prometheus exporter (PROMETHEUS_ENABLED=true), as upstream's image.
EXPOSE 8191/tcp 8192/tcp
# Liveness only: /ready (which needs Chrome) is left for operators to probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch(`http://127.0.0.1:${process.env.PORT||8191}/health`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["bun", "src/server.ts"]
