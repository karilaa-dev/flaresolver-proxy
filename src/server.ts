import type { Server } from "bun";
import { adapterName, adapterVersion, compatVersion, config, type ProxySettings } from "./config";
import {
  AccessDenied, acquireSlot, browserInfo, closeContext, createSession, destroy, disconnect, inSession, navigate,
  sessionContext, sessionExists, sessionIds, temporaryContext, userAgent,
} from "./browser";
import { strictCompat, upstreamDeniedMessage } from "./compat";
import { log } from "./log";
import { probeChrome, runStartupSelfTest } from "./startup";
import { hostname, record, startMetricsServer } from "./metrics";
import { pyFloatRepr, pyHostname, pyRepr, pyTruthy } from "./python";
import { redactText } from "./redact";
import { BadRequest, parseCommand, type Command } from "./validate";

class Timeout extends Error {}

const adapterHeader = { "X-Adapter": `${adapterName}/${adapterVersion}` };
/** JSON responses. Strict mode uses Bottle's bare `application/json` content type. */
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  strictCompat()
    ? new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...adapterHeader, ...headers } })
    : Response.json(body, { status, headers: { ...adapterHeader, ...headers } });

/** Seconds as Python prints a float, so timeout messages read like upstream's ("60.0", "0.01"). */
const seconds = (ms: number) => pyFloatRepr(ms / 1000);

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
  const strict = c.nav.strict === true;
  // An explicit request proxy wins over PROXY_URL, as upstream. It is parsed only when a context uses it.
  const requested = () => c.proxy?.settings() ?? config.defaultProxy;
  if (c.session !== undefined) {
    const id = c.session;
    return inSession(id, async () => {
      const release = await acquireSlot(signal);
      try {
        const exists = sessionExists(id);
        if (c.proxy && exists) log.debug(`Session ${JSON.stringify(id)} exists; its own proxy is used, not the request's.`);
        // Default: a session created or rotated here keeps the request/PROXY_URL proxy (sticky).
        // Strict: FlareSolverr v3.5.2 creates and TTL-recreates such sessions without any proxy.
        if (strict && !exists && (c.proxy || config.defaultProxy)) {
          log.warn(`Strict compatibility: session ${JSON.stringify(id)} is created without a proxy (${c.proxy ? "the request's proxy" : describeProxy(config.defaultProxy)} not applied), as FlareSolverr v3.5.2 does.`);
        }
        const context = await sessionContext(id, c.ttlMinutes, signal, strict
          ? { create: () => undefined, rotateDirect: true }
          : { create: requested });
        return await navigate(context, c.nav, signal, true);
      } finally {
        release();
      }
    });
  }
  const proxy = requested();
  const release = await acquireSlot(signal);
  try {
    log.debug(`Temporary context via ${describeProxy(proxy)}`);
    const context = await temporaryContext(signal, proxy);
    try {
      return await navigate(context, c.nav, signal);
    } finally {
      await closeContext(context);
    }
  } finally {
    release();
  }
}

/** Upstream wraps every request.* failure as "Error solving the challenge. <reason>". */
function upstreamFailure(error: unknown) {
  // Validation errors keep their own text (strict ones that upstream wraps already carry the prefix).
  if (error instanceof BadRequest) return error;
  const reason = error instanceof AccessDenied && error.block.vendor === "Cloudflare" ? upstreamDeniedMessage : describe(error);
  return new Error(`Error solving the challenge. ${reason}`);
}

async function execute(c: Command, signal: AbortSignal | undefined) {
  switch (c.cmd) {
    case "sessions.list":
      return { message: "", sessions: sessionIds() };
    case "sessions.destroy": {
      const id = c.session;
      if (id === undefined) throw new Error("The session doesn't exist.");
      return withDeadline(c.timeoutMs, signal, s => inSession(id, async () => {
        s.throwIfAborted();
        if (!(await destroy(id))) throw new Error("The session doesn't exist.");
        return { message: "The session has been removed." };
      }));
    }
    case "sessions.create": {
      const id = c.session ?? crypto.randomUUID();
      let proxy: ProxySettings | undefined;
      const created = await withDeadline(c.timeoutMs, signal, s => inSession(id, () =>
        createSession(id, s, () => (proxy = c.proxy?.settings() ?? config.defaultProxy))));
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
/** Bottle's MEMFILE_MAX: the largest JSON body upstream reads. */
export const UPSTREAM_JSON_LIMIT = 102400;

/** An error upstream's Bottle error plugin reports as HTTP 500 `{"error": "(status, 'reason')"}`. */
class BottleError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(`(${status}, ${pyRepr(reason)})`);
  }
}

/**
 * The request body as upstream's `request.json` sees it: undefined when the content type is not JSON or
 * the body is empty. Strict mode applies Bottle's 100 KiB JSON limit and its exact media-type match;
 * MAX_BODY_BYTES bounds every body in both modes.
 */
async function readBody(req: Request, strict: boolean): Promise<unknown> {
  const header = req.headers.get("content-type") ?? "";
  const mediaType = strict ? header.toLowerCase().split(";")[0] : header.split(";")[0].trim().toLowerCase();
  if (!jsonTypes.has(mediaType)) return undefined;
  if (strict) {
    if (Number(req.headers.get("content-length") ?? -1) > UPSTREAM_JSON_LIMIT) throw new BottleError(413, "Request entity too large");
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > UPSTREAM_JSON_LIMIT) throw new BottleError(413, "Request entity too large");
    if (!bytes.length) return undefined;
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new BottleError(400, "Invalid JSON");
    }
  }
  const text = await req.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new SyntaxError("Invalid JSON");
  }
}

/**
 * The Prometheus `domain` label, or undefined when upstream's exporter would skip the request. Default
 * mode counts every call (final URL host, else request URL host, else "unknown"). Strict mode follows
 * upstream: urllib's hostname (Python's None is the label "None"), and no count when upstream's
 * exporter fails (a non-JSON or non-object body, a non-string URL).
 */
function metricsDomain(strict: boolean, solutionUrl: string | undefined, body: unknown) {
  if (!strict) return hostname(solutionUrl) ?? hostname((body as { url?: unknown } | undefined)?.url) ?? "unknown";
  if (solutionUrl) return pyHostname(solutionUrl) ?? "None";
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const url = (body as { url?: unknown }).url;
  if (!pyTruthy(url)) return "unknown";
  if (typeof url !== "string") return undefined;
  return pyHostname(url) ?? "None";
}

export async function handleV1(req: Request, server?: Server<unknown>) {
  const strict = strictCompat();
  let body: unknown;
  let unreadable: unknown;
  try {
    body = await readBody(req, strict);
  } catch (error) {
    if (error instanceof BottleError) return json({ error: error.message }, 500);
    if (error instanceof SyntaxError) return routeError(400, "Invalid JSON");
    unreadable = error; // e.g. the client went away mid-body: reported in the usual envelope below
  }
  // Bottle: `request.json or {}`. A truthy non-object fails in upstream's controller with a Python error.
  const parsed = body;
  if (strict) {
    if (!pyTruthy(body)) body = {};
    else if (typeof body !== "object" || Array.isArray(body)) return json({ error: "Request body must be a JSON object." }, 500);
  } else if (body === undefined) {
    body = {};
  }

  const startTimestamp = Date.now();
  let status = 200;
  let payload: Record<string, unknown>;
  let label = "?";
  try {
    if (unreadable) throw unreadable;
    const command = parseCommand(body, strict);
    // Browser work has an independent deadline. Disable the socket timer for this request only.
    if ("timeoutMs" in command) server?.timeout(req, 0);
    for (const warning of command.warnings) log.warn(warning);
    label = command.cmd + ("nav" in command ? ` ${new URL(command.nav.url).host}` : "");
    payload = { status: "ok", ...(await execute(command, req.signal)) };
  } catch (error) {
    // A valid JSON command that fails returns the upstream 500 envelope.
    status = 500;
    payload = { status: "error", message: `Error: ${describe(error)}` };
    if (!(error instanceof BadRequest)) log.error(redactText(String(payload.message)));
  }
  const endTimestamp = Date.now();
  const domain = metricsDomain(strict, (payload.solution as { url?: string } | undefined)?.url, strict ? parsed : body);
  if (domain !== undefined) record(domain, String(payload.message ?? ""), (endTimestamp - startTimestamp) / 1000);
  log.info(`${label} -> ${status} in ${endTimestamp - startTimestamp} ms`);
  return json({ ...payload, startTimestamp, endTimestamp, version: compatVersion }, status);
}

/** Bottle's JSON error body for routing errors. */
const routeError = (status: number, error: string, headers?: Record<string, string>) =>
  json({ error, status_code: status }, status, headers);

/**
 * The request path as Bottle routes it: percent-decoded, then UTF-8 (invalid bytes dropped), so
 * `/%68ealth` is `/health` and a 404 names the decoded path.
 */
export function routePath(rawUrl: string) {
  const afterAuthority = rawUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "");
  const raw = afterAuthority.split(/[?#]/, 1)[0] || "/";
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "%" && /^[0-9a-f]{2}$/i.test(raw.slice(i + 1, i + 3))) {
      bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...new TextEncoder().encode(raw[i]));
    }
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes)).replace(/�/g, "");
}

export async function handle(req: Request, server?: Server<unknown>) {
  const strict = strictCompat();
  const path = routePath(req.url);
  const isGet = req.method === "GET" || req.method === "HEAD";
  switch (path) {
    case "/v1":
      if (req.method !== "POST") return routeError(405, "Method not allowed.", { Allow: "POST" });
      return handleV1(req, server);
    case "/":
    case "/health":
    case "/ready":
      // Bottle lists the routes' own methods ("GET"); HEAD is answered as GET in both modes.
      if (!isGet) return routeError(405, "Method not allowed.", { Allow: strict ? "GET" : "GET, HEAD" });
      break;
    default:
      return routeError(404, `Not found: ${pyRepr(path)}`);
  }
  if (path === "/health") return json({ status: "ok" }); // Liveness, as upstream.
  if (path === "/ready") {
    // Not in upstream: readiness that Chrome answers over CDP.
    try {
      await withDeadline(5000, undefined, s => browserInfo(s));
      return json({ status: "ok" });
    } catch (error) {
      return json({ status: "error", message: `Error: Chrome unreachable: ${describe(error)}` }, 503);
    }
  }
  // The user agent adapter contexts send (Chrome's own, HeadlessChrome normalized), as in solutions.
  const agent = await withDeadline(5000, undefined, s => userAgent(s)).catch(() => null);
  const index = { msg: "FlareSolverr is ready!", version: compatVersion, userAgent: agent };
  // Strict: upstream's exact fields. The adapter identifies itself in the X-Adapter header only.
  if (strict) return json(index);
  return json({
    ...index,
    adapter: {
      name: adapterName,
      version: adapterVersion,
      compatibility: `Partial FlareSolverr ${compatVersion} /v1 API. Pages are rendered by Chrome as received. Cloudflare and DDoS-Guard verification challenges are waited out for every request like FlareSolverr v3.5.2; embedded Turnstile tokens are returned when a request sets 'tabs_till_verify'. Cloudflare block pages are reported as errors.`,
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
  if (config.ignoreCertificateErrors) {
    log.warn("IGNORE_CERTIFICATE_ERRORS is on: adapter-owned tabs accept invalid TLS certificates. Karakeep's tabs are unaffected.");
  }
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
    error: error => {
      log.error(redactText(`Unhandled request error: ${describe(error)}`));
      return json({ status: "error", message: `Error: ${describe(error)}` }, 500);
    },
  });
  metrics = startMetricsServer();
  log.info(`Listening on http://${server.hostname}:${server.port}`);
  return server;
}

class StartupError extends Error {}

if (import.meta.main) {
  start().catch(async error => {
    log.error(error instanceof StartupError ? error.message : redactText(`Startup failed: ${describe(error)}`));
    await disconnect().catch(() => {});
    log.closeFile();
    process.exit(1);
  });
}
