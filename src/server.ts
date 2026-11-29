import type { Server } from "bun";
import { adapterName, adapterVersion, compatVersion, config, type ProxySettings } from "./config";
import {
  acquireSlot, browserInfo, createSession, destroy, disconnect, inSession, navigate,
  sessionContext, sessionIds, temporaryContext,
} from "./browser";
import { log } from "./log";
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
  // An explicit request proxy wins over PROXY_URL, as upstream; for a session see sessionContext.
  const proxy = c.proxy ?? config.defaultProxy;
  if (c.session) {
    const id = c.session;
    return inSession(id, async () => {
      const release = await acquireSlot(signal);
      try {
        if (c.proxy && sessionIds().includes(id)) log.debug(`Session ${JSON.stringify(id)} exists; its own proxy is used, not the request's.`);
        return await navigate(await sessionContext(id, c.ttlMinutes, signal, proxy), c.nav, signal);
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
      const solution = await withDeadline(c.timeoutMs, signal, s => load(c, s));
      return {
        // Nothing is solved. A Cloudflare challenge (cf-mitigated: challenge) is an error from navigate();
        // any other page, including block pages, is returned as Chrome rendered it.
        message: "Page rendered by Chrome.",
        solution,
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
      compatibility: `Partial FlareSolverr ${compatVersion} /v1 API. Pages are rendered by Chrome as received; Cloudflare challenges (cf-mitigated: challenge) are reported as errors and never solved.`,
    },
  });
}

export function start() {
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: config.maxBodyBytes,
    idleTimeout: 255,
    fetch: handle,
    error: error => json({ status: "error", message: `Error: ${describe(error)}` }, 500),
  });
  const metrics = startMetricsServer();
  log.info(`${adapterName} ${adapterVersion} (FlareSolverr ${compatVersion} API) listening on http://${server.hostname}:${server.port}`);
  if (config.defaultProxy) log.info(`Default proxy (PROXY_URL): ${describeProxy(config.defaultProxy)}`);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await metrics?.stop(true);
    await server.stop(true);
    await disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return server;
}

if (import.meta.main) start();
