import { chromium, type Browser, type BrowserContext, type Page, type Response } from "playwright-core";
import { config, MAX_DEADLINE_MS, type ProxySettings } from "./config";
import { log } from "./log";

/**
 * Chrome is owned by Karakeep. This module only ever creates its own isolated
 * browser contexts (Target.createBrowserContext with disposeOnDetach) and never
 * uses the default context for service requests.
 */

let connection: Promise<Browser> | undefined;

export function browser() {
  if (!connection) {
    const attempt = chromium.connectOverCDP(config.chromeEndpoint, { noDefaults: true, timeout: 10000 });
    connection = attempt;
    const reset = () => {
      if (connection === attempt) connection = undefined;
    };
    attempt.then(b => b.once("disconnected", () => {
      reset();
      // Chrome disposes our contexts when the CDP connection drops; forget them too.
      for (const [id, entry] of sessions) if (entry.browser === b) sessions.delete(id);
    }), reset);
  }
  return connection;
}

/** Probe the live CDP connection, including when the browser has previously answered. */
export async function browserInfo(signal?: AbortSignal) {
  const b = await browser();
  signal?.throwIfAborted();
  const session = await b.newBrowserCDPSession();
  const detach = () => session.detach().catch(() => {});
  signal?.addEventListener("abort", detach, { once: true });
  try {
    signal?.throwIfAborted();
    return await session.send("Browser.getVersion");
  } finally {
    signal?.removeEventListener("abort", detach);
    await detach();
  }
}

/* ---------- concurrency ---------- */

let active = 0;
const waiting: Array<() => void> = [];

/** Wait for a free navigation slot; rejects if the deadline passes while queued. */
export function acquireSlot(signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  if (active < config.maxConcurrency) {
    active++;
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(release);
    };
    const onAbort = () => {
      const index = waiting.indexOf(grant);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    };
    waiting.push(grant);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/* ---------- sessions ---------- */

interface SessionEntry { context: BrowserContext; browser: Browser; created: number; proxy?: ProxySettings }
const sessions = new Map<string, SessionEntry>();
const queues = new Map<string, Promise<void>>();

export const sessionIds = () => Array.from(sessions.keys());
let pendingCreations = 0;

/** Order navigation and TTL rotation for the same cookie jar. */
export function inSession<T>(id: string, run: () => Promise<T>) {
  const result = (queues.get(id) ?? Promise.resolve()).then(run);
  const tail = result.then(() => {}, () => {});
  queues.set(id, tail);
  void tail.then(() => {
    if (queues.get(id) === tail) queues.delete(id);
  });
  return result;
}

export async function destroy(id: string) {
  const entry = sessions.get(id);
  if (!entry) return false;
  sessions.delete(id);
  await entry.context.close().catch(() => {});
  return true;
}

// A named context holds cookies between requests, but only one request page should live in it.
const requestPages = new WeakMap<BrowserContext, Promise<Page>>();

/** Loopback goes direct, as with Chrome's own --proxy-server (Playwright would otherwise proxy it). */
const loopbackBypass = "localhost,127.0.0.1,[::1]";

async function newContext(signal: AbortSignal, proxy?: ProxySettings) {
  const b = await browser();
  signal.throwIfAborted();
  const context = await b.newContext({
    acceptDownloads: false,
    ...(proxy && { proxy: { ...proxy, bypass: loopbackBypass } }),
  });
  if (signal.aborted) {
    await context.close().catch(() => {});
    signal.throwIfAborted();
  }
  context.on("page", async page => {
    const owner = await requestPages.get(context)?.catch(() => undefined);
    if (owner !== page) await page.close().catch(() => {});
  });
  return { b, context };
}

// All callers hold the per-ID queue. Publish the new context only after Chrome accepts it.
async function installSession(id: string, signal: AbortSignal, proxy?: ProxySettings) {
  const { b, context } = await newContext(signal, proxy);
  if (!b.isConnected() || context.isClosed()) throw new Error("Chrome disconnected during session creation.");
  if (signal.aborted) {
    await context.close().catch(() => {});
    signal.throwIfAborted();
  }
  sessions.set(id, { context, browser: b, created: Date.now(), proxy });
  context.once("close", () => {
    if (sessions.get(id)?.context === context) sessions.delete(id);
  });
  return context;
}

/** Create a named session; returns false if it already exists. */
export async function createSession(id: string, signal: AbortSignal, proxy?: ProxySettings) {
  signal.throwIfAborted();
  if (sessions.has(id)) return false;
  if (sessions.size + pendingCreations >= config.maxSessions) {
    throw new Error(`Session limit (${config.maxSessions}) reached.`);
  }
  pendingCreations++;
  try {
    await installSession(id, signal, proxy);
    return true;
  } finally {
    pendingCreations--;
  }
}

/** Call under inSession so only one request at a time uses or replaces this cookie jar. */
export async function sessionContext(id: string, ttlMinutes: number, signal: AbortSignal, proxy?: ProxySettings) {
  signal.throwIfAborted();
  const entry = sessions.get(id);
  if (!entry) {
    await createSession(id, signal, proxy);
    const created = sessions.get(id);
    if (!created) throw new Error("Chrome disconnected during session creation.");
    return created.context;
  }
  if (!ttlMinutes || Date.now() - entry.created < ttlMinutes * 60000) return entry.context;
  log.debug(`Session ${JSON.stringify(id)} is older than its TTL; recreating it.`);
  // The old entry keeps its slot, cookies and proxy until replacement succeeds.
  const replacement = await installSession(id, signal, entry.proxy);
  await entry.context.close().catch(() => {});
  return replacement;
}

/** A throwaway context for one request; closed by the caller. */
export async function temporaryContext(signal: AbortSignal, proxy?: ProxySettings) {
  return (await newContext(signal, proxy)).context;
}

/* ---------- navigation ---------- */

export type Cookies = Parameters<BrowserContext["addCookies"]>[0];
export interface Navigation {
  url: string;
  postData?: string;
  cookies: Cookies;
  returnOnlyCookies: boolean;
  returnScreenshot: boolean;
  disableMedia: boolean;
  waitInSeconds: number;
}

async function submit(page: Page, url: string, postData: string) {
  const [response] = await Promise.all([
    page.waitForNavigation({ waitUntil: "load" }),
    page.evaluate(({ url, postData }) => {
      const form = document.createElement("form");
      form.method = "POST";
      form.action = url;
      const fields = document.createDocumentFragment();
      for (const [name, value] of new URLSearchParams(postData)) {
        const field = document.createElement("input");
        field.type = "hidden";
        field.name = name;
        field.value = value;
        fields.append(field);
      }
      form.append(fields);
      document.body.append(form);
      HTMLFormElement.prototype.submit.call(form);
    }, { url, postData }),
  ]);
  return response;
}

const blockedTypes = new Set(["image", "media", "font", "stylesheet"]);
const redirects = new Set([301, 302, 303, 307, 308]);
const withoutHash = (url: string) => url.split("#")[0];

/** Responses that never become the page's document: redirect hops and 204/205 (Chrome keeps the old page). */
const isDocumentCandidate = (status: number) => !redirects.has(status) && status !== 204 && status !== 205;

/** Raised when the committed document is a Cloudflare challenge; nothing is attempted to pass it. */
export class VerificationRequired extends Error {
  constructor() {
    super("Site requires verification (Cloudflare challenge, cf-mitigated: challenge); this service does not solve challenges.");
  }
}

/** `cf-mitigated: challenge` per Cloudflare's docs; repeated headers arrive joined by ", " or newlines. */
export const isCloudflareChallenge = (value: string | null) =>
  !!value && value.split(/[,\n]/).some(v => v.trim().toLowerCase() === "challenge");

export async function navigate(context: BrowserContext, req: Navigation, signal: AbortSignal) {
  signal.throwIfAborted();
  const opening = context.newPage();
  requestPages.set(context, opening);
  const page = await opening;
  const cancel = () => { void page.close().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    page.setDefaultTimeout(0); // The caller's deadline covers the entire request.
    page.setDefaultNavigationTimeout(0);
    if (req.cookies.length) await context.addCookies(req.cookies);
    if (req.disableMedia) {
      // The page can close under a pending route (deadline, client gone, shutdown); ignore that.
      await page.route("**/*", route =>
        (blockedTypes.has(route.request().resourceType()) ? route.abort() : route.continue()).catch(() => {}));
    }
    // Track the main frame's document responses so the reported status/headers match the committed page.
    let pending: Response | undefined;
    let committed: Response | undefined;
    page.on("response", response => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() && isDocumentCandidate(response.status())) {
        pending = response;
      }
    });
    page.on("requestfailed", request => {
      if (pending?.request() === request) pending = undefined;
    });
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame() && pending && withoutHash(pending.url()) === withoutHash(frame.url())) {
        committed = pending;
        pending = undefined; // History API updates keep the current document's response.
      }
    });
    const initial = req.postData === undefined
      ? await page.goto(req.url, { waitUntil: "load" })
      : await submit(page, req.url, req.postData);
    if (!req.returnOnlyCookies && req.waitInSeconds) await page.waitForTimeout(Math.min(req.waitInSeconds * 1000, MAX_DEADLINE_MS));
    // Settle any navigation the page itself started (e.g. meta refresh) without solving anything.
    await page.waitForLoadState("load");
    const url = page.url();
    const response = committed ?? initial;
    if (!response) throw new Error("Chrome returned no document response.");
    // Cloudflare's documented signal for a challenge page. Report it as an error; never interact with it.
    if (isCloudflareChallenge(await response.headerValue("cf-mitigated"))) throw new VerificationRequired();
    const cookies = (await context.cookies(url)).map(cookie => ({
      ...cookie,
      // Selenium's field, as upstream FlareSolverr returns it: whole seconds, persistent cookies only.
      ...(cookie.expires > 0 && { expiry: Math.floor(cookie.expires) }),
      session: cookie.expires === -1,
      size: Buffer.byteLength(cookie.name + cookie.value),
    }));
    const html = req.returnOnlyCookies ? undefined : await page.content();
    if (html !== undefined && config.logHtml) log.debug(`Response HTML:\n${html}`);
    return {
      url,
      status: response.status(),
      cookies,
      userAgent: await page.evaluate(() => navigator.userAgent),
      ...(html !== undefined && { headers: await response.allHeaders(), response: html }),
      ...(req.returnScreenshot && { screenshot: (await page.screenshot({ fullPage: false })).toString("base64") }),
      turnstile_token: null, // Upstream field; never set because this service does not solve Turnstile.
    };
  } finally {
    requestPages.delete(context);
    signal.removeEventListener("abort", cancel);
    await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    await page.close().catch(() => {});
  }
}

/** Close everything this service created, then drop the CDP transport. Chrome keeps running. */
export async function disconnect() {
  const b = await connection?.catch(() => undefined);
  connection = undefined;
  await Promise.all(Array.from(sessions.keys(), destroy));
  // For connectOverCDP, close() only closes the WebSocket; Karakeep's default context is untouched.
  await b?.close().catch(() => {});
}
