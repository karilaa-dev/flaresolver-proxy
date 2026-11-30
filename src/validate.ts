import { config, proxySettings, type ProxySettings } from "./config";
import type { Cookies, Navigation, SessionId } from "./browser";
import { strictCompat, type SeleniumCookieInput } from "./compat";
import { PythonError, pyInt, pyStr, pyTruthy, pyTypeName } from "./python";

/** A request the service rejects. Like upstream FlareSolverr, /v1 reports it as HTTP 500 with status "error". */
export class BadRequest extends Error {}

/**
 * Strict mode: upstream raises these inside its request handler, after the controller's own checks, so
 * its message carries this prefix. The adapter rejects them before navigating (see README).
 */
const solving = (reason: string) => new BadRequest(`Error solving the challenge. ${reason}`);

/**
 * The request's `proxy`, validated only when a browser context is created with it. A session that
 * already exists, a duplicate `sessions.create`, and (strict mode) any named session never use it, as
 * upstream, so a malformed proxy there is ignored rather than failing the request.
 */
export interface ProxyRequest { settings(): ProxySettings }
/** undefined: no explicit proxy (PROXY_URL, else direct). */
export type ProxyChoice = ProxyRequest | undefined;

export type Command =
  | {
    cmd: "request.get" | "request.post"; nav: Navigation; session?: SessionId;
    /** 0: no TTL. Strict mode passes a negative TTL through, which replaces the session on every request. */
    ttlMinutes: number;
    timeoutMs: number; proxy: ProxyChoice; warnings: string[];
  }
  | { cmd: "sessions.create"; session?: SessionId; timeoutMs: number; proxy: ProxyChoice; warnings: string[] }
  | { cmd: "sessions.list"; warnings: string[] }
  | { cmd: "sessions.destroy"; session?: SessionId; timeoutMs: number; warnings: string[] };

const sameSite: Record<string, "Strict" | "Lax" | "None"> = { strict: "Strict", lax: "Lax", none: "None" };

type Body = Record<string, unknown>;
const present = (value: unknown) => value !== undefined && value !== null;
const isObject = (value: unknown): value is Body => !!value && typeof value === "object" && !Array.isArray(value);

/** Booleans; "true"/"false" strings and 0/1 are accepted because some clients serialize them that way. */
function bool(body: Body, key: string, fallback = false, where = `'${key}'`) {
  const value = body[key];
  if (!present(value)) return fallback;
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 1) return value === 1;
  if (typeof value === "string" && /^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  throw new BadRequest(`${where} must be a boolean.`);
}

/** Numbers; numeric strings are accepted, as upstream coerces them with int(). */
function number(value: unknown, where: string): number | undefined {
  if (!present(value) || (typeof value === "string" && value.trim() === "")) return undefined;
  const n = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new BadRequest(`${where} must be a number.`);
  return n;
}

/**
 * Session IDs are strings or JSON numbers; a number and its decimal string are different sessions, as
 * upstream keys its sessions by the JSON value. null, "" and 0 mean "no session", as upstream's
 * `if req.session` treats them; strict mode also treats false that way, as upstream does.
 */
function sessionId(body: Body, strict: boolean, inRequest: boolean): SessionId | undefined {
  const value = body.session;
  if (strict ? !pyTruthy(value) : !present(value) || value === "" || value === 0) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (strict && typeof value === "object") {
    const reason = `unhashable type: '${pyTypeName(value)}'`;
    throw inRequest ? solving(reason) : new BadRequest(reason);
  }
  throw new BadRequest("'session' must be a string or a number.");
}

function httpUrl(value: unknown, where = "url") {
  if (typeof value !== "string" || !value) throw new BadRequest(`'${where}' must be a URL string.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequest(`'${where}' is not a valid URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BadRequest(`'${where}' must use http or https.`);
  return url;
}

/**
 * Cookies in the CDP shape this service returns, or the Selenium shape upstream returns (`expiry`).
 * A cookie without `domain` or `url` becomes a host-only cookie for the request URL's host, at `path`
 * (default "/"), as Selenium's add_cookie does for the current page. The whole array is validated before
 * the browser changes anything.
 */
function cookies(value: unknown, pageUrl: URL): Cookies {
  if (!present(value)) return [];
  if (!Array.isArray(value)) throw new BadRequest("'cookies' must be an array.");
  return value.map((raw, index) => {
    const where = `cookies[${index}]`;
    if (!isObject(raw)) throw new BadRequest(`${where} must be an object.`);
    const c = raw;
    if (typeof c.name !== "string" || !c.name) throw new BadRequest(`${where}.name must be a non-empty string.`);
    if (typeof c.value !== "string") throw new BadRequest(`${where}.value must be a string.`);
    const path = present(c.path) && c.path !== "" ? c.path : "/";
    if (typeof path !== "string" || !path.startsWith("/")) throw new BadRequest(`${where}.path must start with "/".`);
    if (present(c.domain) && typeof c.domain !== "string") throw new BadRequest(`${where}.domain must be a string.`);
    if (present(c.url) && typeof c.url !== "string") throw new BadRequest(`${where}.url must be a string.`);
    const origin = c.url && !c.domain ? httpUrl(c.url, `${where}.url`) : pageUrl;
    const cookie: Cookies[number] = {
      name: c.name,
      value: c.value,
      domain: typeof c.domain === "string" && c.domain ? c.domain : origin.hostname,
      path: c.url && !c.domain && !c.path ? origin.pathname.slice(0, origin.pathname.lastIndexOf("/") + 1) : path,
    };
    const expires = number(c.expires, `${where}.expires`) ?? number(c.expiry, `${where}.expiry`);
    if (expires !== undefined && expires !== -1) {
      if (expires < 0 || expires > 253402300799) throw new BadRequest(`${where}.expiry must be Unix time in seconds.`);
      cookie.expires = expires;
    }
    if (present(c.httpOnly)) cookie.httpOnly = bool(c, "httpOnly", false, `${where}.httpOnly`);
    cookie.secure = bool(c, "secure", Boolean(c.url && !c.domain && origin.protocol === "https:"), `${where}.secure`);
    if (present(c.sameSite) && c.sameSite !== "") {
      const canonical = typeof c.sameSite === "string" ? sameSite[c.sameSite.toLowerCase()] : undefined;
      if (!canonical) throw new BadRequest(`${where}.sameSite must be Strict, Lax or None.`);
      cookie.sameSite = canonical;
    }
    return cookie;
  });
}

const seleniumSameSite = new Set(["Strict", "Lax", "None"]);

/**
 * Strict mode: cookies with the exact types Selenium's add_cookie and ChromeDriver accept (no string or
 * number coercion), checked in their order with their messages. Upstream navigates first and installs
 * cookies one by one, so an invalid entry leaves the earlier ones set; the adapter validates the whole
 * array before navigating and changes nothing. Domain and path defaults are left to the browser step,
 * which applies them to the page the first navigation landed on. Only `expiry` sets a lifetime.
 */
function seleniumCookies(value: unknown): SeleniumCookieInput[] {
  if (!pyTruthy(value)) return [];
  if (!Array.isArray(value)) throw solving("'cookies' must be an array.");
  const invalid = (what: string) => solving(`Message: invalid argument: ${what}`);
  return value.map((raw, index) => {
    if (!isObject(raw)) throw solving(`cookies[${index}] must be an object.`);
    const c = raw;
    const has = (key: string) => Object.hasOwn(c, key);
    // Selenium's delete_cookie(name) runs first and refuses a blank name.
    if (has("name") && (!pyTruthy(c.name) || (typeof c.name === "string" && !c.name.trim()))) {
      throw solving("Cookie name cannot be empty");
    }
    // Selenium asserts the SameSite spelling before ChromeDriver sees the cookie (upstream: an empty message).
    if (has("sameSite") && !seleniumSameSite.has(c.sameSite as string)) throw invalid("invalid 'sameSite'");
    if (typeof c.name !== "string") throw invalid("missing 'name'");
    if (typeof c.value !== "string") throw invalid("missing 'value'");
    for (const key of ["domain", "path"] as const) if (has(key) && typeof c[key] !== "string") throw invalid(`invalid '${key}'`);
    for (const key of ["secure", "httpOnly"] as const) if (has(key) && typeof c[key] !== "boolean") throw invalid(`invalid '${key}'`);
    if (has("expiry") && !(typeof c.expiry === "number" && Number.isSafeInteger(c.expiry) && c.expiry >= 0)) {
      throw invalid("invalid 'expiry'");
    }
    const cookie: SeleniumCookieInput = { name: c.name, value: c.value };
    if (typeof c.path === "string" && c.path) cookie.path = c.path;
    if (typeof c.domain === "string" && c.domain) cookie.domain = c.domain;
    if (has("secure")) cookie.secure = c.secure as boolean;
    if (has("httpOnly")) cookie.httpOnly = c.httpOnly as boolean;
    if (has("sameSite")) cookie.sameSite = c.sameSite as SeleniumCookieInput["sameSite"];
    if (has("expiry")) cookie.expiry = c.expiry as number;
    return cookie;
  });
}

/** Parse `proxy: {url, username?, password?}` into Playwright settings, at the moment it is used. */
function proxySettingsOf(value: unknown): ProxySettings {
  if (!isObject(value)) throw new BadRequest("'proxy' must be an object with a 'url'.");
  if (typeof value.url !== "string") throw new BadRequest("'proxy.url' must be a string.");
  for (const key of ["username", "password"] as const) {
    if (present(value[key]) && typeof value[key] !== "string") throw new BadRequest(`'proxy.${key}' must be a string.`);
  }
  const username = present(value.username) && value.username !== "" ? (value.username as string) : undefined;
  const password = present(value.password) && value.password !== "" ? (value.password as string) : undefined;
  try {
    return proxySettings(value.url, username, password);
  } catch (error) {
    throw new BadRequest((error as Error).message);
  }
}

/**
 * A missing or null `proxy`, `{}`, or a null/empty `url` (Prowlarr sends all-null fields when no proxy
 * is configured) means "no explicit proxy". Anything else is checked only when it is used.
 */
function proxy(value: unknown): ProxyChoice {
  if (!present(value)) return undefined;
  if (isObject(value) && (!present(value.url) || value.url === "")) return undefined;
  let parsed: ProxySettings | undefined;
  return { settings: () => (parsed ??= proxySettingsOf(value)) };
}

function timeout(body: Body) {
  // Upstream: missing or < 1 means 60000. Values above the server maximum are clamped.
  const value = number(body.maxTimeout, "'maxTimeout'");
  const ms = value === undefined || value < 1 ? config.defaultTimeoutMs : value;
  return Math.min(ms, config.maxTimeoutMs);
}

/** Strict: upstream's `int(req.maxTimeout)` for every command (booleans count, floats truncate). */
function strictTimeout(body: Body) {
  let ms = config.defaultTimeoutMs;
  if (present(body.maxTimeout)) {
    try {
      const value = pyInt(body.maxTimeout);
      if (value >= 1) ms = value;
    } catch (error) {
      if (!(error instanceof PythonError)) throw error;
      throw new BadRequest(error.message);
    }
  }
  return Math.min(ms, config.maxTimeoutMs);
}

/** Strict: upstream's `if req.waitInSeconds and req.waitInSeconds > 0`. A string fails the comparison. */
function strictWait(body: Body) {
  const wait = body.waitInSeconds;
  if (!pyTruthy(wait)) return 0;
  if (typeof wait === "boolean") return 1;
  if (typeof wait === "number") return Math.max(wait, 0);
  throw solving(`'>' not supported between instances of '${pyTypeName(wait)}' and 'int'`);
}

/** Strict: upstream's `timedelta(minutes=ttl) if ttl else None`. A negative TTL expires every request. */
function strictTtl(body: Body) {
  const ttl = body.session_ttl_minutes;
  if (!pyTruthy(ttl)) return 0;
  if (typeof ttl === "boolean") return 1;
  if (typeof ttl === "number") return ttl;
  throw solving(`unsupported type for timedelta minutes component: ${pyTypeName(ttl)}`);
}

/**
 * Upstream's tabs_till_verify: the number of Tab presses needed to reach the Turnstile checkbox.
 * Only request.get uses it; request.post ignores it, as FlareSolverr v3.5.2 does.
 */
function tabsTillVerify(body: Body) {
  const value = number(body.tabs_till_verify, "'tabs_till_verify'");
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) throw new BadRequest("'tabs_till_verify' must be a non-negative integer.");
  return value;
}

/** Fields that upstream FlareSolverr accepts but ignores (removed in v2). */
const legacy = ["headers", "userAgent", "returnRawHtml", "download"] as const;

/**
 * Validate one /v1 command. Strict mode follows upstream's controller order: `cmd` presence, then
 * `maxTimeout` for every command, then the command itself (`postData` before `url` for request.post).
 */
export function parseCommand(input: unknown, strict = strictCompat()): Command {
  if (!isObject(input)) throw new BadRequest("Request body must be a JSON object.");
  const body = input;
  const cmd = body.cmd;
  if (!present(cmd)) throw new BadRequest("Request parameter 'cmd' is mandatory.");
  const warnings = legacy.filter(key => present(body[key]))
    .map(key => `Request parameter '${key}' was removed in FlareSolverr v2 and is ignored.`);
  const strictMs = strict ? strictTimeout(body) : undefined;
  const timeoutMs = () => strictMs ?? timeout(body);

  switch (cmd) {
    case "sessions.list":
      return { cmd: "sessions.list", warnings };
    case "sessions.destroy":
      return { cmd: "sessions.destroy", session: sessionId(body, strict, false), timeoutMs: timeoutMs(), warnings };
    case "sessions.create":
      return {
        cmd: "sessions.create", session: sessionId(body, strict, false), timeoutMs: timeoutMs(), proxy: proxy(body.proxy), warnings,
      };
    case "request.get":
    case "request.post":
      return requestCommand(cmd as "request.get" | "request.post", body, strict, timeoutMs, warnings);
    default: {
      const shown = strict ? pyStr(cmd) : typeof cmd === "string" ? cmd : JSON.stringify(cmd);
      throw new BadRequest(`Request parameter 'cmd' = '${shown}' is invalid.`);
    }
  }
}

function requestCommand(
  cmd: "request.get" | "request.post", body: Body, strict: boolean, timeoutMs: () => number, warnings: string[],
): Command {

  const postMissing = () => new BadRequest("Request parameter 'postData' is mandatory in 'request.post' command.");
  if (strict && cmd === "request.post" && !present(body.postData)) throw postMissing();
  if (!present(body.url)) throw new BadRequest(`Request parameter 'url' is mandatory in '${cmd}' command.`);
  const url = httpUrl(body.url);
  let postData: string | undefined;
  if (cmd === "request.post") {
    if (!present(body.postData)) throw postMissing();
    if (typeof body.postData !== "string") throw new BadRequest("'postData' must be a string.");
    postData = body.postData;
  } else if (present(body.postData)) {
    throw new BadRequest("Cannot use 'postBody' when sending a GET request.");
  }
  // Upstream supports the Turnstile tab count only for GET; POST silently ignores it.
  const tabs = cmd === "request.get" ? tabsTillVerify(body) : undefined;
  const timeoutValue = timeoutMs();
  const choice = proxy(body.proxy);

  if (!strict) {
    return {
      cmd, session: sessionId(body, false, true), timeoutMs: timeoutValue, proxy: choice, warnings,
      ttlMinutes: Math.max(number(body.session_ttl_minutes, "'session_ttl_minutes'") ?? 0, 0),
      nav: {
        url: url.href,
        postData,
        cookies: cookies(body.cookies, url),
        ...(tabs !== undefined && { tabsTillVerify: tabs }),
        returnOnlyCookies: bool(body, "returnOnlyCookies"),
        returnScreenshot: bool(body, "returnScreenshot"),
        disableMedia: bool(body, "disableMedia", config.disableMedia),
        waitInSeconds: Math.max(number(body.waitInSeconds, "'waitInSeconds'") ?? 0, 0),
      },
    };
  }

  // Upstream evaluates these in _resolve_challenge: the TTL, then the session lookup, then (after the
  // first navigation) the cookies, then the wait. Booleans use Python truthiness ("false" is true).
  const named = pyTruthy(body.session);
  const ttlMinutes = named ? strictTtl(body) : 0;
  const session = named ? sessionId(body, true, true) : undefined;
  const selenium = seleniumCookies(body.cookies);
  const returnOnlyCookies = pyTruthy(body.returnOnlyCookies);
  return {
    cmd, session, ttlMinutes, timeoutMs: timeoutValue, proxy: choice, warnings,
    nav: {
      url: url.href,
      postData,
      cookies: [],
      seleniumCookies: selenium,
      strict,
      ...(tabs !== undefined && { tabsTillVerify: tabs }),
      returnOnlyCookies,
      returnScreenshot: pyTruthy(body.returnScreenshot),
      disableMedia: present(body.disableMedia) ? pyTruthy(body.disableMedia) : config.disableMedia,
      waitInSeconds: returnOnlyCookies ? 0 : strictWait(body),
    },
  };
}
