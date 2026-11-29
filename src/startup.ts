import type { BrowserContext } from "playwright-core";
import { config, type ProxySettings } from "./config";
import { browserInfo, navigate, temporaryContext } from "./browser";
import { log } from "./log";

export type SelfTestResult =
  | { ok: true; url: string; status: number; ms: number }
  | { ok: false; error: string; ms: number };

type Context = Pick<BrowserContext, "close">;
export interface SelfTestOptions {
  timeoutMs?: number;
  proxy?: ProxySettings;
  /** Stops the test early, e.g. on SIGTERM during startup. */
  signal?: AbortSignal;
  /** Injected in tests; defaults to an isolated temporary context in Karakeep's Chrome. */
  openContext?: (signal: AbortSignal, proxy?: ProxySettings) => Promise<Context>;
  /** Injected in tests; defaults to the renderer's navigate(), which owns the context's single request page. */
  visit?: (context: Context, url: string, signal: AbortSignal) => Promise<{ url: string; status: number }>;
}

/** One plain GET through the renderer: no cookies, no waiting, no HTML, no screenshot. */
const ordinaryVisit = (context: Context, url: string, signal: AbortSignal) => navigate(context as BrowserContext, {
  url, cookies: [], returnOnlyCookies: true, returnScreenshot: false, disableMedia: false, waitInSeconds: 0,
}, signal);

/** Drop credentials, query and fragment from a URL before it is logged. */
export function redactUrl(raw: string) {
  try {
    const u = new URL(raw);
    const auth = u.username || u.password ? "***@" : "";
    return `${u.protocol}//${auth}${u.host}${u.pathname}${u.search ? "?***" : ""}`;
  } catch {
    return "<invalid URL>";
  }
}
/** Redact every URL inside a message (Playwright and CDP errors quote them). */
export const redactText = (text: string) => text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()]+/gi, redactUrl);

const firstLine = (error: unknown) => redactText((error instanceof Error ? error.message : String(error)).split("\n")[0]);

/**
 * TEST_URL self-test: one ordinary GET navigation in a throwaway context under a fixed deadline
 * (DEFAULT_TIMEOUT_MS) via PROXY_URL if set. No cookies, waits or HTML; challenge handling follows
 * the renderer. The context is always closed. Any HTTP status means Chrome can load pages; status
 * >= 400 is a warning for the caller.
 */
export async function selfTest(url: string, options: SelfTestOptions = {}): Promise<SelfTestResult> {
  const {
    timeoutMs = config.defaultTimeoutMs, proxy = config.defaultProxy, openContext = temporaryContext, visit = ordinaryVisit,
  } = options;
  const started = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  let held: Context | undefined;
  let closing: Promise<unknown> | undefined;
  const closeContext = () => closing ??= held?.close().catch(() => {});
  const aborted = Promise.withResolvers<never>();
  aborted.promise.catch(() => {});
  const onAbort = () => {
    aborted.reject(signal.reason);
    void closeContext(); // Makes a pending navigation reject promptly.
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const run = async () => {
    const context = await openContext(signal, proxy);
    held = context;
    try {
      signal.throwIfAborted();
      const result = await visit(context, url, signal);
      return { ok: true as const, url: result.url, status: result.status, ms: Date.now() - started };
    } finally {
      // Also runs when the context arrives after the deadline already fired.
      await closeContext();
    }
  };
  try {
    signal.throwIfAborted();
    return await Promise.race([run(), aborted.promise]);
  } catch (error) {
    const reason = signal.aborted
      ? (deadline.aborted ? new Error(`Timeout after ${timeoutMs} ms.`) : signal.reason)
      : error;
    return { ok: false, error: firstLine(reason), ms: Date.now() - started };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Log the self-test outcome as upstream's startup test does; returns whether startup may continue. */
export async function runStartupSelfTest(url: string, options: SelfTestOptions = {}) {
  const shown = redactUrl(url);
  log.info(`Testing web browser with TEST_URL ${shown} ...`);
  const result = await selfTest(url, options);
  if (!result.ok) {
    log.error(`Startup self-test failed: could not load TEST_URL ${shown}: ${result.error}`);
    return false;
  }
  const detail = `HTTP ${result.status} from ${redactUrl(result.url)} in ${result.ms} ms`;
  if (result.status >= 400) log.warn(`Startup self-test: Chrome loaded the page but the site answered ${detail}.`);
  else log.info(`Test successful! ${detail}.`);
  return true;
}

/** Without TEST_URL: a non-fatal CDP probe (no page, no network traffic) so a missing Chrome shows up in the log. */
export async function probeChrome(probe: (signal: AbortSignal) => Promise<{ userAgent: string; product?: string }> = browserInfo) {
  try {
    const info = await probe(AbortSignal.timeout(10000));
    log.info(`Chrome ${info.product ? `(${info.product}) ` : ""}at ${redactUrl(config.chromeEndpoint)}; User-Agent: ${info.userAgent}`);
    if (/HeadlessChrome/i.test(info.userAgent)) {
      log.warn(
        "Chrome is running headless. Cloudflare and similar anti-bot challenges often refuse headless browsers; " +
        "use a headful Chrome under a virtual display (as upstream FlareSolverr does) for those sites.",
      );
    }
    return true;
  } catch (error) {
    log.warn(`Chrome is not reachable at ${redactUrl(config.chromeEndpoint)} yet: ${firstLine(error)}. Requests will fail until it is.`);
    return false;
  }
}
