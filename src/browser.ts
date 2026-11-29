import {
  chromium, type Browser, type BrowserContext, type CDPSession, type Page, type Response,
} from "playwright-core";
import { config, MAX_DEADLINE_MS, type ProxySettings } from "./config";
import {
  AccessDenied, chromedriverPageSource, classifyBlock, collectSignals, contextEmulation, isCloudflareChallenge,
  seleniumCookie, upstreamBlockedUrls, upstreamFormPage, VerificationRequired,
  type Block, type CdpCookie, type SeleniumCookieInput,
} from "./compat";
import { log } from "./log";

export { AccessDenied, isCloudflareChallenge, VerificationRequired } from "./compat";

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

/** Probe one live CDP connection, including when the browser has previously answered. */
async function readBrowserInfo(b: Browser, signal?: AbortSignal) {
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

export async function browserInfo(signal?: AbortSignal) {
  return readBrowserInfo(await browser(), signal);
}

/** Settle with `work`, or reject as soon as `signal` aborts. A late rejection of `work` is swallowed. */
export function abortable<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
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
export const sessionProxy = (id: string) => sessions.get(id)?.proxy;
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

/** The one page each context may have: the session's persistent tab or a one-off request's tab. */
const owners = new WeakMap<BrowserContext, Promise<Page>>();
/** Persistent tabs of named sessions, so sessionStorage and history survive between requests. */
const tabs = new WeakMap<BrowserContext, Page>();

/** Loopback goes direct, as with Chrome's own --proxy-server (Playwright would otherwise proxy it). */
const loopbackBypass = "localhost,127.0.0.1,[::1]";

async function newContext(signal: AbortSignal, proxy?: ProxySettings) {
  const b = await browser();
  const { userAgent } = await readBrowserInfo(b, signal);
  signal.throwIfAborted();
  const context = await b.newContext({
    acceptDownloads: false,
    ...contextEmulation(userAgent),
    ...(proxy && { proxy: { ...proxy, bypass: loopbackBypass } }),
  });
  if (signal.aborted) {
    await context.close().catch(() => {});
    signal.throwIfAborted();
  }
  // Popups and window.open targets are closed at once; only the owner page may live.
  context.on("page", async page => {
    const owner = await owners.get(context)?.catch(() => undefined);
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

/**
 * Call under inSession so only one request at a time uses or replaces this cookie jar.
 * `proxy` applies when the session is created here. A TTL replacement keeps the session's own proxy,
 * unless `rotationProxy` is given (strict mode passes "direct", as upstream recreates without a proxy).
 */
export async function sessionContext(
  id: string, ttlMinutes: number, signal: AbortSignal, proxy?: ProxySettings, rotationProxy?: "direct",
) {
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
  const replacement = await installSession(id, signal, rotationProxy === "direct" ? undefined : entry.proxy);
  await entry.context.close().catch(() => {});
  return replacement;
}

/** A throwaway context for one request; closed by the caller. */
export async function temporaryContext(signal: AbortSignal, proxy?: ProxySettings) {
  return (await newContext(signal, proxy)).context;
}

async function openTab(context: BrowserContext, signal: AbortSignal) {
  const opening = context.newPage();
  owners.set(context, opening);
  // If the request ends first, the tab is still closed once Chrome creates it.
  opening.then(p => { if (signal.aborted && tabs.get(context) !== p) void p.close().catch(() => {}); }, () => {});
  const page = await abortable(signal, opening);
  page.setDefaultTimeout(0); // The caller's deadline covers the entire request.
  page.setDefaultNavigationTimeout(0);
  return page;
}

async function sessionTab(context: BrowserContext, signal: AbortSignal) {
  const existing = tabs.get(context);
  if (existing && !existing.isClosed()) return existing;
  const page = await openTab(context, signal);
  tabs.set(context, page);
  page.once("crash", () => dropTab(context, page));
  return page;
}

function dropTab(context: BrowserContext, page: Page) {
  if (tabs.get(context) === page) tabs.delete(context);
  return page.close().catch(() => {});
}

/* ---------- navigation ---------- */

export type Cookies = Parameters<BrowserContext["addCookies"]>[0];
export interface Navigation {
  url: string;
  postData?: string;
  /** Default mode: added to the context before the first navigation, for the request URL. */
  cookies: Cookies;
  /** Strict mode: Selenium add_cookie inputs, applied after the first navigation, then the page reloads. */
  seleniumCookies?: SeleniumCookieInput[];
  returnOnlyCookies: boolean;
  returnScreenshot: boolean;
  disableMedia: boolean;
  waitInSeconds: number;
  /** Upstream's tabs_till_verify: solve an embedded Turnstile widget before capture (GET only). */
  tabsTillVerify?: number;
  /** Mirror FlareSolverr v3.5.2's response and request semantics. */
  strict?: boolean;
}

/** An opaque-origin, UTF-8 page from which a POST form is submitted (no Origin, no Referer). */
const blankDocument = "data:text/html;charset=utf-8,<!DOCTYPE html><html><body></body></html>";

const blockedTypes = new Set(["image", "media", "font", "stylesheet"]);
const redirects = new Set([301, 302, 303, 307, 308]);
const withoutHash = (url: string) => url.split("#")[0];

/** Responses that never become the page's document: redirect hops and 204/205 (Chrome keeps the old page). */
const isDocumentCandidate = (status: number) => !redirects.has(status) && status !== 204 && status !== 205;

type Step = <T>(work: Promise<T>) => Promise<T>;

/** Match the final main-frame loader to the HTTP response that supplied its document.
 * A history or fragment update keeps the loader. A networkless document gets a different one. */
async function trackDocuments(page: Page, cdp: CDPSession, step: Step) {
  const { frameTree } = await step(cdp.send("Page.getFrameTree"));
  // These event streams can arrive in either order. Preserve response order for repeated
  // visits to the same URL, so an uncommitted request cannot overwrite the active response.
  const documents = new Map<string, { loaders: string[]; responses: Response[] }>();
  const entry = (url: string) => {
    const key = withoutHash(url);
    let item = documents.get(key);
    if (!item) {
      item = { loaders: [], responses: [] };
      documents.set(key, item);
    }
    return item;
  };
  const onResponse = (response: Response) => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() && /^https?:/.test(response.url()) && isDocumentCandidate(response.status())) {
      entry(response.url()).responses.push(response);
    }
  };
  cdp.on("Network.responseReceived", event => {
    if (event.type === "Document" && event.requestId === event.loaderId && event.frameId === frameTree.frame.id
        && /^https?:/.test(event.response.url) && isDocumentCandidate(event.response.status)) {
      entry(event.response.url).loaders.push(event.loaderId);
    }
  });
  await step(cdp.send("Network.enable"));
  page.on("response", onResponse);
  return {
    async current() {
      const { frameTree: current } = await step(cdp.send("Page.getFrameTree"));
      for (const { loaders, responses } of documents.values()) {
        const index = loaders.indexOf(current.frame.loaderId);
        if (index !== -1) return responses[index];
      }
    },
    stop() { page.off("response", onResponse); },
  };
}

/** A GET that always loads a new document, also when only the fragment differs from the tab's URL. */
async function load(page: Page, url: string, step: Step) {
  if (url.includes("#") && withoutHash(page.url()) === withoutHash(url)) await step(page.goto("about:blank"));
  return step(page.goto(url, { waitUntil: "load" }));
}

async function submit(page: Page, url: string, postData: string, strict: boolean, step: Step) {
  await step(page.goto(strict ? upstreamFormPage(postData) : blankDocument, { waitUntil: "load" }));
  const [response] = await step(Promise.all([
    page.waitForNavigation({ waitUntil: "load" }),
    strict
      ? page.evaluate(url => {
        const form = document.getElementById("hackForm") as HTMLFormElement;
        Element.prototype.setAttribute.call(form, "action", url);
        HTMLFormElement.prototype.submit.call(form);
      }, url)
      : page.evaluate(({ url, postData }) => {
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
  ]));
  return response;
}

/** Selenium's delete_cookie(name) then add_cookie(cookie), against the page's current URL. */
async function addSeleniumCookies(cdp: CDPSession, url: string, cookies: SeleniumCookieInput[], step: Step) {
  const host = new URL(url).hostname;
  for (const c of cookies) {
    // ChromeDriver refuses a domain the current document does not belong to (CDP alone would accept it).
    const domain = c.domain?.replace(/^\./, "").toLowerCase();
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) throw new Error(`invalid cookie domain '${c.domain}'`);
    const visible = (await step(cdp.send("Network.getCookies", { urls: [url] }))).cookies;
    for (const old of visible.filter(v => v.name === c.name)) {
      await step(cdp.send("Network.deleteCookies", { name: c.name, url, domain: old.domain, path: old.path }));
    }
    const result = await step(cdp.send("Network.setCookie", {
      name: c.name, value: c.value, url, path: c.path ?? "/",
      ...(c.domain && { domain: c.domain }),
      secure: c.secure ?? false, httpOnly: c.httpOnly ?? false,
      ...(c.sameSite && { sameSite: c.sameSite }),
      ...(c.expiry !== undefined && { expires: c.expiry }),
    }).catch(() => ({ success: false })));
    if (result.success === false) throw new Error(`unable to set cookie '${c.name}'`);
  }
}

/* ---------- Turnstile CAPTCHA solving (upstream tabs_till_verify) ---------- */

const turnstileSelector = "input[name='cf-turnstile-response']";
const verifyButtonSelector = "input[type='button'][value='Verify you are human']";

/** A transient error while the page replaces its document, e.g. a challenge reloading itself. */
const isNavigationRace = (error: unknown) =>
  error instanceof Error && /Execution context was destroyed|Cannot find context|Frame was detached|frame got detached/i.test(error.message);

/** Current values of every response input, read atomically. Pages may embed more than one widget. */
async function turnstileValues(page: Page, step: Step) {
  return step(page.evaluate(
    selector => Array.from(document.querySelectorAll<HTMLInputElement>(selector), element => element.value),
    turnstileSelector,
  ));
}

/** Upstream's focus helper, used when a click attempt did not produce a token. */
async function resetFocus(page: Page, step: Step) {
  await step(page.evaluate(() => {
    document.getElementById("__focus_helper")?.remove();
    const element = document.createElement("button");
    element.id = "__focus_helper";
    element.style.position = "fixed";
    element.style.top = "0";
    element.style.left = "0";
    element.style.opacity = "0.01";
    element.style.pointerEvents = "none";
    document.body.prepend(element);
    element.focus();
  }));
}

/** Upstream's click_verify: pause, Tab to the widget, press Space, then click the verify button. */
async function clickVerify(
  page: Page, tabs: number, step: Step, signal: AbortSignal, stillChallenged?: () => Promise<boolean>,
) {
  const active = async () => !stillChallenged || await stillChallenged();

  await step(page.waitForTimeout(5000));
  if (!(await active())) {
    log.debug("Challenge cleared before verification input; not pressing keys.");
    return;
  }
  try {
    for (let i = 0; i < tabs; i++) {
      if (!(await active())) return;
      await step(page.keyboard.press("Tab"));
      await step(page.waitForTimeout(100));
    }
    await step(page.waitForTimeout(1000));
    if (!(await active())) return;
    await step(page.keyboard.press("Space"));
    log.debug(`Cloudflare verify checkbox clicked after ${tabs} tabs.`);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AccessDenied) throw error;
    log.debug(`Cloudflare verify checkbox not found on the page: ${(error as Error).message.split("\n")[0]}`);
    return;
  }

  if (!(await active())) return;
  const handle = await step(
    page.locator(verifyButtonSelector).first().elementHandle({ timeout: 1000 }).catch(() => null),
  );
  if (handle) {
    try {
      // A trusted Playwright click bound to the checked document: a navigation detaches the
      // handle and the click throws instead of acting on the destination page.
      if (await active()) {
        await step(handle.click({ noWaitAfter: true, position: { x: 5, y: 7 }, timeout: 1000 }));
        log.debug("The Cloudflare 'Verify you are human' button found and clicked.");
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AccessDenied) throw error;
      log.debug("The Cloudflare 'Verify you are human' button not found on the page.");
    } finally {
      await handle.dispose().catch(() => {});
    }
  } else {
    log.debug("The Cloudflare 'Verify you are human' button not found on the page.");
  }
  await step(page.waitForTimeout(2000));
}

/**
 * Upstream's _resolve_turnstile_captcha/_get_turnstile_token: only a document that carries the
 * response input is solved, and only a token that differs from the pre-click value is accepted.
 * Retries until the request deadline, as upstream's func_timeout does. Upstream watches the first
 * input only; a page can embed several widgets (e.g. one invisible, one interactive), so every
 * input is checked and the first newly filled one wins.
 */
async function solveTurnstile(page: Page, tabs: number, step: Step, signal: AbortSignal) {
  let initial: string[];
  try {
    initial = await turnstileValues(page, step);
  } catch (error) {
    if (signal.aborted || !isNavigationRace(error)) throw error;
    return null;
  }
  if (initial.length === 0) {
    log.debug("Turnstile challenge not found.");
    return null;
  }
  log.info(`Turnstile challenge detected. Selector found: ${turnstileSelector}`);
  const seen = new Set(initial.filter(Boolean));
  for (;;) {
    await clickVerify(page, tabs, step, signal);
    let tokens: string[];
    try {
      tokens = await turnstileValues(page, step);
    } catch (error) {
      if (signal.aborted || !isNavigationRace(error)) throw error;
      tokens = [];
    }
    const token = tokens.find(value => value !== "" && !seen.has(value));
    if (token) {
      log.info(`Turnstile token: ${token}`);
      return token;
    }
    if (tokens.length === 0) {
      // The click navigated or removed the widget; capture the page it settled on without a token.
      log.debug("Turnstile widget disappeared after verification; continuing.");
      return null;
    }
    log.debug("Failed to extract the Turnstile token; retrying.");
    try {
      await resetFocus(page, step);
      await step(page.waitForTimeout(1000));
    } catch (error) {
      if (signal.aborted || !isNavigationRace(error)) throw error;
      log.debug("Turnstile page navigated while resetting focus; continuing without a token.");
      return null;
    }
  }
}

/** Identify a committed verification or denial page from headers and the main document. */
async function detectBlock(
  page: Page, response: Response, headers: Record<string, string>, step: Step, mitigatedHeader = true,
): Promise<Block | undefined> {
  if (mitigatedHeader && isCloudflareChallenge(headers["cf-mitigated"])) {
    return { kind: "verification", vendor: "Cloudflare", evidence: "Cloudflare challenge, cf-mitigated: challenge" };
  }
  if (!("cf-ray" in headers) && !/cloudflare|ddos-guard/i.test(headers.server ?? "")) return;
  const signals = await step(page.mainFrame().evaluate(collectSignals));
  return classifyBlock(response.status(), headers, signals);
}

/** Report a verification or denial page that remains after challenge handling. */
async function inspect(
  page: Page, response: Response, headers: Record<string, string>, step: Step, mitigatedHeader = true,
) {
  const block = await detectBlock(page, response, headers, step, mitigatedHeader);
  if (!block) return;
  log.info(`Detected ${block.evidence} on ${new URL(response.url()).host}.`);
  if (block.kind === "denial") throw new AccessDenied(block);
  throw new VerificationRequired(block.evidence);
}

/** A challenge page's document can briefly vanish while it reloads itself; read across that gap. */
async function readBlock(page: Page, documents: Awaited<ReturnType<typeof trackDocuments>>, step: Step) {
  // Bound only the missing-response gap. A committed HTTP document may use the request deadline.
  let missingSince: number | undefined;
  for (;;) {
    const response = await documents.current();
    if (!response) {
      missingSince ??= Date.now();
      if (Date.now() - missingSince >= 1000) return undefined;
      await step(page.waitForTimeout(100));
      continue;
    }
    missingSince = undefined;
    const headers = await step(response.allHeaders());
    if (!("cf-ray" in headers) && !/cloudflare|ddos-guard/i.test(headers.server ?? "")) {
      return { response, block: undefined };
    }
    try {
      const signals = await step(page.mainFrame().evaluate(collectSignals));
      if (signals.readyState === "loading") {
        await step(page.waitForTimeout(100));
        continue;
      }
      const current = await documents.current();
      if (!current || current !== response) continue;
      return { response: current, block: classifyBlock(current.status(), headers, signals) };
    } catch (error) {
      if (!isNavigationRace(error)) throw error;
    }
  }
}

/** A challenge already on the page before the widget interaction; its response carries the markers. */
async function challengeBeforeSolve(
  page: Page, documents: Awaited<ReturnType<typeof trackDocuments>>, step: Step,
) {
  const state = await readBlock(page, documents, step);
  if (state?.block?.kind === "denial") throw new AccessDenied(state.block);
  return state?.block ? state.response : undefined;
}

/**
 * Upstream waits up to BROWSER_WAIT_TIMEOUT for the challenge's titles and selectors to disappear,
 * and clicks verify only when that wait times out. Poll the document the same way. Runs for every
 * request; the challenge loop presses Tab once, as upstream does. A challenge seen before the
 * widget interaction is passed in so clearing it in place counts.
 */
async function waitForChallenge(
  page: Page, documents: Awaited<ReturnType<typeof trackDocuments>>, step: Step, signal: AbortSignal,
  initialChallenge?: Response,
) {
  let challengedOn = initialChallenge;
  let announced = initialChallenge !== undefined;
  const read = () => readBlock(page, documents, step);

  let state = await read();
  if (!state) return { solved: false, challengedOn: undefined };
  for (;;) {
    if (!state.block) return { solved: challengedOn !== undefined, challengedOn };
    if (state.block.kind === "denial") throw new AccessDenied(state.block);
    if (!announced) {
      announced = true;
      log.info(`Detected ${state.block.evidence} on ${new URL(state.response.url()).host}; waiting for it to clear.`);
    }
    challengedOn = state.response;

    // Upstream polls until the timeout; only a timeout leads to another click.
    const deadline = Date.now() + config.browserWaitTimeoutMs;
    let cleared = false;
    while (Date.now() < deadline) {
      await step(page.waitForTimeout(Math.min(500, deadline - Date.now())));
      const next = await read();
      if (!next) return { solved: true, challengedOn };
      if (!next.block) {
        cleared = true;
        break;
      }
      if (next.block.kind === "denial") throw new AccessDenied(next.block);
      state = next;
      challengedOn = next.response;
    }
    if (cleared) return { solved: true, challengedOn };

    await clickVerify(page, 1, step, signal, async () => {
      const next = await read();
      if (next?.block?.kind === "denial") throw new AccessDenied(next.block);
      if (next?.block) challengedOn = next.response;
      return next?.block !== undefined;
    });

    const next = await read();
    if (!next) return { solved: true, challengedOn };
    state = next;
    if (state.block) {
      challengedOn = state.response;
      announced = true;
    }
  }
}

/**
 * Upstream waits for the challenge document to be replaced after the markers clear, so a
 * redirect that lands just after the challenge is not captured as the response.
 */
async function waitForReplacement(
  page: Page, documents: Awaited<ReturnType<typeof trackDocuments>>, step: Step, initial: Response | undefined,
) {
  if (!initial) return false;
  const deadline = Date.now() + config.browserWaitTimeoutMs;
  for (;;) {
    // Check before sleeping: a fast replacement (or BROWSER_WAIT_TIMEOUT=0) must not be missed.
    const current = await documents.current();
    if (current && current !== initial) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await step(page.waitForTimeout(Math.min(100, remaining)));
  }
}

/**
 * Render one request. `persistent` reuses the context's session tab and leaves it on the final page;
 * otherwise the tab is the caller's to discard with its context.
 */
export async function navigate(context: BrowserContext, req: Navigation, signal: AbortSignal, persistent = false) {
  signal.throwIfAborted();
  const strict = req.strict === true;
  const step: Step = work => abortable(signal, work);
  const page = persistent ? await sessionTab(context, signal) : await openTab(context, signal);
  let documents: Awaited<ReturnType<typeof trackDocuments>> | undefined;
  const attaching = context.newCDPSession(page);
  let succeeded = false;
  try {
    signal.throwIfAborted();
    const cdp = await step(attaching);
    documents = await trackDocuments(page, cdp, step);
    if (req.disableMedia && strict) {
      // Upstream's extension list through Network.setBlockedURLs; cleared when this CDP session detaches.
      await step(cdp.send("Network.setBlockedURLs", { urls: upstreamBlockedUrls }));
    } else if (req.disableMedia) {
      // The page can close under a pending route (deadline, client gone, shutdown); ignore that.
      await step(page.route("**/*", route =>
        (blockedTypes.has(route.request().resourceType()) ? route.abort() : route.continue()).catch(() => {})));
    }
    const open = () => (req.postData === undefined
      ? load(page, req.url, step)
      : submit(page, req.url, req.postData, strict, step));
    // Upstream's tabs_till_verify applies to GET only; POST ignores it.
    const solveEmbeddedTurnstile = req.tabsTillVerify !== undefined && req.postData === undefined;
    let turnstileToken: string | null = null;
    let initialChallenge: Response | undefined;
    if (strict) {
      // Upstream navigates, sets cookies for the page it landed on (after redirects), then loads again.
      await open();
      // Upstream solves the CAPTCHA before installing input cookies and reloading.
      if (solveEmbeddedTurnstile) {
        initialChallenge = await challengeBeforeSolve(page, documents, step);
        turnstileToken = await solveTurnstile(page, req.tabsTillVerify!, step, signal);
      }
      if (req.seleniumCookies?.length) {
        await addSeleniumCookies(cdp, page.url(), req.seleniumCookies, step);
        await open();
        initialChallenge = undefined; // the reload replaced the document the widget was solved on
      }
    } else {
      if (req.cookies.length) await step(context.addCookies(req.cookies));
      await open();
      if (solveEmbeddedTurnstile) {
        initialChallenge = await challengeBeforeSolve(page, documents, step);
        turnstileToken = await solveTurnstile(page, req.tabsTillVerify!, step, signal);
      }
    }
    // Settle any navigation the page itself started (e.g. meta refresh) without solving anything.
    await step(page.waitForLoadState("load"));
    // Upstream waits out a detected challenge for every request, GET and POST, before capturing.
    let challengeSolved = false;
    let challengedResponse: Response | undefined;
    let challenge = initialChallenge;
    for (;;) {
      const watch = await waitForChallenge(page, documents, step, signal, challenge);
      if (!watch.solved) break;
      challengeSolved = true;
      challengedResponse = watch.challengedOn;
      if (!(await waitForReplacement(page, documents, step, challengedResponse))) break;
      challenge = undefined; // the replacement may itself be a challenge
    }
    if (!req.returnOnlyCookies && req.waitInSeconds) {
      await step(page.waitForTimeout(Math.min(req.waitInSeconds * 1000, MAX_DEADLINE_MS)));
    }
    // The challenge or the wait may have let the page navigate; report the document it settled on.
    // Check for an HTTP document first: a stalled blob:/data: page would otherwise hold this wait.
    const pending = await readBlock(page, documents, step);
    if (!pending) throw new Error("Chrome returned no document response.");
    await step(page.waitForLoadState("load"));
    const url = page.url();
    const response = await documents.current();
    if (!response) throw new Error("Chrome returned no document response.");
    const headers = await step(response.allHeaders());
    // A cf-mitigated header on the response whose own markers we watched clear is solved.
    await inspect(page, response, headers, step, !(challengeSolved && challengedResponse === response));

    const cookies = strict
      ? (await step(cdp.send("Network.getCookies", { urls: [url] }))).cookies
        .map(c => seleniumCookie(c as CdpCookie))
      : (await step(context.cookies(url))).map(cookie => ({
        ...cookie,
        // Selenium's field, as upstream FlareSolverr returns it: whole seconds, persistent cookies only.
        ...(cookie.expires > 0 && { expiry: Math.floor(cookie.expires) }),
        session: cookie.expires === -1,
        size: Buffer.byteLength(cookie.name + cookie.value),
      }));
    const html = req.returnOnlyCookies
      ? undefined
      : await step(strict ? page.evaluate(chromedriverPageSource) : page.content());
    if (html !== undefined && config.logHtml) log.debug(`Response HTML:\n${html}`);
    const userAgent = await step(page.evaluate(() => navigator.userAgent));
    const screenshot = req.returnScreenshot
      ? (await step(page.screenshot({ fullPage: false }))).toString("base64")
      : undefined;
    succeeded = true;
    return {
      url,
      // Upstream (Selenium) cannot see the response: it always reports 200 and empty headers.
      status: strict ? 200 : response.status(),
      ...(html !== undefined && { headers: strict ? {} : headers, response: html }),
      cookies,
      userAgent,
      ...(screenshot !== undefined && { screenshot }),
      turnstile_token: turnstileToken,
      ...(challengeSolved && { challengeSolved }),
    };
  } finally {
    documents?.stop();
    if (req.disableMedia && !strict && persistent && !signal.aborted) {
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    }
    const detach = attaching.then(session => session.detach()).catch(() => {});
    if (!signal.aborted) await detach;
    if (!persistent) await page.close().catch(() => {});
    else if (!succeeded) await quiesce(context, page, signal.aborted);
  }
}

/**
 * After a failed, blocked or abandoned session request, stop whatever the tab was doing (a pending
 * navigation, challenge scripts) before the next request. sessionStorage survives about:blank; a tab
 * that cannot be reset, or whose request was abandoned mid-flight, is closed and reopened next time.
 */
async function quiesce(context: BrowserContext, page: Page, aborted: boolean) {
  if (page.isClosed()) return void dropTab(context, page);
  if (aborted) return void (await dropTab(context, page));
  try {
    await page.goto("about:blank", { timeout: 3000 });
  } catch {
    await dropTab(context, page);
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
