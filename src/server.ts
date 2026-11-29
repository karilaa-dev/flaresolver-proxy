import type { Server } from "bun";
import { adapterName, adapterVersion, compatVersion, config, type ProxySettings } from "./config";
import {
  AccessDenied, acquireSlot, browserInfo, createSession, destroy, disconnect, inSession, navigate,
  sessionContext, sessionIds, temporaryContext,
} from "./browser";
import { strictCompat, upstreamDeniedMessage } from "./compat";
import { log } from "./log";
import { probeChrome, runStartupSelfTest } from "./startup";
import { hostname, record, startMetricsServer } from "./metrics";
import { BadRequest, parseCommand, type Command } from "./validate";

class Timeout extends Error {}

const adapterHeader = { "X-Adapter": `${adapterName}/${adapterVersion}` };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...adapterHeader, ...headers } });

/** Seconds as Python prints a float, so timeout messages read like upstream's ("60.0", "0.01"). */
const seconds = (ms: number) => {
  const s = ms / 1000;
  return Number.isInteger(s) ? s.toFixed(1) : String(s);
};

/** Run work under one total deadline that also covers queueing and context setup. */
async function withDeadline<T>(ms: number, outer: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Timeout(`Timeout after ${seconds(ms)} seconds.`)), ms);
  const signal = outer ? AbortSignal.any([controller.signal, outer]) : controller.signal;
  try {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([work(signal), aborted.promise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  } finally {
    clearTimeout(timer);
  }
}

const describeProxy = (proxy?: ProxySettings) => (proxy ? `${proxy.server}${proxy.username !== undefined ? " (auth)" : ""}` : "direct");

async function load(c: Extract<Command, { nav: unknown }>, signal: AbortSignal) {
  // An explicit request proxy wins over PROXY_URL, as upstream.
  const proxy = c.proxy ?? config.defaultProxy;
  const strict = c.nav.strict === true;
  if (c.session) {
    const id = c.session;
    return inSession(id, async () => {
      const release = await acquireSlot(signal);
      try {
        const exists = sessionIds().includes(id);
        if (c.proxy && exists) log.debug(`Session ${JSON.stringify(id)} exists; its own proxy is used, not the request's.`);
        // Default: a session created or rotated here keeps the request/PROXY_URL proxy (sticky).
        // Strict: FlareSolverr v3.5.2 creates and TTL-recreates such sessions without any proxy.
        if (strict && proxy && !exists) {
          log.warn(`Strict compatibility: session ${JSON.stringify(id)} is created without a proxy (${describeProxy(proxy)} not applied), as FlareSolverr v3.5.2 does.`);
        }
        const context = strict
          ? await sessionContext(id, c.ttlMinutes, signal, undefined, "direct")
          : await sessionContext(id, c.ttlMinutes, signal, proxy);
        return await navigate(context, c.nav, signal, true);
      } finally {
        release();
      }
    });
  }
  const release = await acquireSlot(signal);
  try {
    log.debug(`Temporary context via ${describeProxy(proxy)}`);
    const context = await temporaryContext(signal, proxy);
    try {
      return await navigate(context, c.nav, signal);
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    release();
  }
}

/** Upstream wraps every request.* failure as "Error solving the challenge. <reason>". */
function upstreamFailure(error: unknown) {
  const reason = error instanceof AccessDenied && error.block.vendor === "Cloudflare" ? upstreamDeniedMessage : describe(error);
  return new Error(`Error solving the challenge. ${reason}`);
}

async function execute(c: Command, signal: AbortSignal | undefined) {
  switch (c.cmd) {
    case "sessions.list":
      return { message: "", sessions: sessionIds() };
    case "sessions.destroy": {
      const id = c.session;
      if (!id) throw new Error("The session doesn't exist.");
      return withDeadline(c.timeoutMs, signal, s => inSession(id, async () => {
        s.throwIfAborted();
        if (!(await destroy(id))) throw new Error("The session doesn't exist.");
        return { message: "The session has been removed." };
      }));
    }
    case "sessions.create": {
      const id = c.session ?? crypto.randomUUID();
      const proxy = c.proxy ?? config.defaultProxy;
      const created = await withDeadline(c.timeoutMs, signal, s => inSession(id, () => createSession(id, s, proxy)));
      if (created) log.debug(`Session ${JSON.stringify(id)} created via ${describeProxy(proxy)}`);
      return { message: created ? "Session created successfully." : "Session already exists.", session: id };
    }
    default: {
      const strict = c.nav.strict === true;
      const solution = await withDeadline(c.timeoutMs, signal, s => load(c, s)).catch(error => {
        throw strict ? upstreamFailure(error) : error;
      });
      const { challengeSolved, ...result } = solution;
      return {
        // Challenge waiting runs for every request. Embedded Turnstile token extraction is opt-in
        // via tabs_till_verify. Known verification and access-denial pages are errors from navigate();
        // any other page, including generic error pages, is returned as Chrome rendered it.
        message: challengeSolved ? "Challenge solved!" : strict ? "Challenge not detected!" : "Page rendered by Chrome.",
        solution: result,
      };
    }
  }
}

function describe(error: unknown) {
  if (error instanceof Error) return error.message.split("\n")[0];
  return String(error);
}

/** Bodies Bottle parses as JSON; anything else reaches upstream's controller as an empty request. */
const jsonTypes = new Set(["application/json", "application/json-rpc"]);

async function readBody(req: Request): Promise<unknown> {
  const mediaType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  if (!jsonTypes.has(mediaType)) return {};
  const text = await req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new SyntaxError("Invalid JSON");
  }
}

export async function handleV1(req: Request, server?: Server<unknown>) {
  const startTimestamp = Date.now();
  let status = 200;
  let payload: Record<string, unknown>;
  let label = "?";
  let body: unknown;
  try {
    body = await readBody(req);
    const command = parseCommand(body);
    // Browser work has an independent deadline. Disable the socket timer for this request only.
    if ("timeoutMs" in command) server?.timeout(req, 0);
    for (const warning of command.warnings) log.warn(warning);
    label = command.cmd + ("nav" in command ? ` ${new URL(command.nav.url).host}` : "");
    payload = { status: "ok", ...(await execute(command, req.signal)) };
  } catch (error) {
    if (error instanceof SyntaxError) return routeError(400, "Invalid JSON");
    // A valid JSON command that fails returns the upstream 500 envelope.
    status = 500;
    payload = { status: "error", message: `Error: ${describe(error)}` };
    if (!(error instanceof BadRequest)) log.error(payload.message);
  }
  const endTimestamp = Date.now();
  const solutionUrl = (payload.solution as { url?: string } | undefined)?.url;
  record(
    hostname(solutionUrl) ?? hostname((body as { url?: unknown } | undefined)?.url) ?? "unknown",
    String(payload.message ?? ""),
    (endTimestamp - startTimestamp) / 1000,
  );
  log.info(`${label} -> ${status} in ${endTimestamp - startTimestamp} ms`);
  return json({ ...payload, startTimestamp, endTimestamp, version: compatVersion }, status);
}

/** Bottle's JSON error body for routing errors. */
const routeError = (status: number, error: string, headers?: Record<string, string>) =>
  json({ error, status_code: status }, status, headers);

export async function handle(req: Request, server?: Server<unknown>) {
  const { pathname } = new URL(req.url);
  const isGet = req.method === "GET" || req.method === "HEAD";
  switch (pathname) {
    case "/v1":
      if (req.method !== "POST") return routeError(405, "Method not allowed.", { Allow: "POST" });
      return handleV1(req, server);
    case "/":
    case "/health":
    case "/ready":
      if (!isGet) return routeError(405, "Method not allowed.", { Allow: "GET, HEAD" });
      break;
    default:
      return routeError(404, `Not found: '${pathname}'`);
  }
  if (pathname === "/health") return json({ status: "ok" }); // Liveness, as upstream.
  if (pathname === "/ready") {
    // Not in upstream: readiness that Chrome answers over CDP.
    try {
      await withDeadline(5000, undefined, s => browserInfo(s));
      return json({ status: "ok" });
    } catch (error) {
      return json({ status: "error", message: `Error: Chrome unreachable: ${describe(error)}` }, 503);
    }
  }
  const info = await withDeadline(5000, undefined, s => browserInfo(s)).catch(() => undefined);
  return json({
    msg: "FlareSolverr is ready!",
    version: compatVersion,
    userAgent: info?.userAgent ?? null,
    adapter: {
      name: adapterName,
      version: adapterVersion,
      compatibility: `Partial FlareSolverr ${compatVersion} /v1 API${strictCompat() ? " (strict compatibility)" : ""}. Pages are rendered by Chrome as received. Cloudflare and DDoS-Guard verification challenges are waited out for every request like FlareSolverr v3.5.2; embedded Turnstile tokens are returned when a request sets 'tabs_till_verify'. Cloudflare block pages are reported as errors.`,
    },
  });
}

/**
 * Process entrypoint: LOG_FILE, startup notes, the optional TEST_URL self-test (before listening, as
 * upstream tests its browser before serving), then the HTTP server(s). SIGTERM/SIGINT stop cleanly.
 */
export async function start() {
  if (config.logFile) log.openFile(config.logFile);
  log.info(`${adapterName} ${adapterVersion} (FlareSolverr ${compatVersion} API) starting`);
  if (log.file) log.info(`Logging to LOG_FILE ${log.file}`);
  for (const warning of config.warnings) log.warn(warning);
  if (config.strictCompat) log.info("FLARESOLVERR_STRICT_COMPAT is on.");
  if (config.locale) log.debug(`Locale from LANG: ${config.locale}`);
  if (config.timezoneId) log.debug(`Time zone from TZ: ${config.timezoneId}`);
  if (config.defaultProxy) log.info(`Default proxy (PROXY_URL): ${describeProxy(config.defaultProxy)}`);

  const stopping = new AbortController();
  let server: Server<unknown> | undefined;
  let metrics: ReturnType<typeof startMetricsServer>;
  const shutdown = async () => {
    if (stopping.signal.aborted) return;
    stopping.abort(new Error("Shutting down."));
    log.info("Shutting down");
    await metrics?.stop(true).catch(() => {});
    await server?.stop(true).catch(() => {});
    await disconnect();
    log.closeFile();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  void probeChrome(); // Non-fatal: Karakeep may start Chrome after this service.
  if (config.testUrl) {
    const ok = await runStartupSelfTest(config.testUrl, { signal: stopping.signal });
    if (stopping.signal.aborted) return undefined; // shutdown() owns the exit.
    if (!ok) throw new StartupError("TEST_URL self-test failed; not starting. Fix Chrome/network access or unset TEST_URL.");
  }

  server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: config.maxBodyBytes,
    idleTimeout: 255,
    fetch: handle,
    error: error => json({ status: "error", message: `Error: ${describe(error)}` }, 500),
  });
  metrics = startMetricsServer();
  log.info(`Listening on http://${server.hostname}:${server.port}`);
  return server;
}

class StartupError extends Error {}

if (import.meta.main) {
  start().catch(async error => {
    log.error(error instanceof StartupError ? error.message : `Startup failed: ${describe(error)}`);
    await disconnect().catch(() => {});
    log.closeFile();
    process.exit(1);
  });
}
