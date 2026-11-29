import { config, proxySettings, type ProxySettings } from "./config";
import type { Cookies, Navigation } from "./browser";
import { strictCompat, type SeleniumCookieInput } from "./compat";

/** A request the service rejects. Like upstream FlareSolverr, /v1 reports it as HTTP 500 with status "error". */
export class BadRequest extends Error {}

/** Proxy requested by the caller: undefined means "use the default" (PROXY_URL or a direct connection). */
export type ProxyChoice = ProxySettings | undefined;

export type Command =
  | {
    cmd: "request.get" | "request.post"; nav: Navigation; session?: string; ttlMinutes: number;
    timeoutMs: number; proxy: ProxyChoice; warnings: string[];
  }
  | { cmd: "sessions.create"; session?: string; timeoutMs: number; proxy: ProxyChoice; warnings: string[] }
  | { cmd: "sessions.list"; warnings: string[] }
  | { cmd: "sessions.destroy"; session?: string; timeoutMs: number; warnings: string[] };

const sameSite: Record<string, "Strict" | "Lax" | "None"> = { strict: "Strict", lax: "Lax", none: "None" };

type Body = Record<string, unknown>;
const present = (value: unknown) => value !== undefined && value !== null;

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

function sessionId(body: Body) {
  const value = body.session;
  if (!present(value) || value === "") return undefined;
  if (typeof value !== "string") throw new BadRequest("'session' must be a string.");
  return value;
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
 * (default "/"), as Selenium's add_cookie does for the current page.
 */
function cookies(value: unknown, pageUrl: URL): Cookies {
  if (!present(value)) return [];
  if (!Array.isArray(value)) throw new BadRequest("'cookies' must be an array.");
  return value.map((raw, index) => {
    const where = `cookies[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BadRequest(`${where} must be an object.`);
    const c = raw as Body;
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

/**
 * Strict mode: cookies as Selenium's add_cookie receives them. Domain and path defaults are left to the
 * browser step, which applies them to the page the first navigation landed on (as ChromeDriver does).
 * Only `expiry` sets a lifetime; ChromeDriver ignores `expires` and other fields.
 */
function seleniumCookies(value: unknown): SeleniumCookieInput[] {
  if (!present(value)) return [];
  if (!Array.isArray(value)) throw new BadRequest("'cookies' must be an array.");
  return value.map((raw, index) => {
    const where = `cookies[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BadRequest(`${where} must be an object.`);
    const c = raw as Body;
    if (typeof c.name !== "string" || !c.name) throw new BadRequest(`${where}.name must be a non-empty string.`);
    if (typeof c.value !== "string") throw new BadRequest(`${where}.value must be a string.`);
    const cookie: SeleniumCookieInput = { name: c.name, value: c.value };
    for (const key of ["path", "domain"] as const) {
      if (!present(c[key]) || c[key] === "") continue;
      if (typeof c[key] !== "string") throw new BadRequest(`${where}.${key} must be a string.`);
      cookie[key] = c[key] as string;
    }
    if (present(c.secure)) cookie.secure = bool(c, "secure", false, `${where}.secure`);
    if (present(c.httpOnly)) cookie.httpOnly = bool(c, "httpOnly", false, `${where}.httpOnly`);
    if (present(c.sameSite) && c.sameSite !== "") {
      const canonical = typeof c.sameSite === "string" ? sameSite[c.sameSite.toLowerCase()] : undefined;
      if (!canonical) throw new BadRequest(`${where}.sameSite must be Strict, Lax or None.`);
      cookie.sameSite = canonical;
    }
    const expiry = number(c.expiry, `${where}.expiry`);
    if (expiry !== undefined) cookie.expiry = expiry;
    return cookie;
  });
}

/**
 * `proxy: {url, username?, password?}`. A missing or null `url` (Prowlarr sends all-null fields when no
 * proxy is configured) or an empty object means "no explicit proxy".
 */
function proxy(value: unknown): ProxyChoice {
  if (!present(value)) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new BadRequest("'proxy' must be an object with a 'url'.");
  const p = value as Body;
  if (!present(p.url) || p.url === "") return undefined;
  if (typeof p.url !== "string") throw new BadRequest("'proxy.url' must be a string.");
  for (const key of ["username", "password"] as const) {
    if (present(p[key]) && typeof p[key] !== "string") throw new BadRequest(`'proxy.${key}' must be a string.`);
  }
  const username = present(p.username) && p.username !== "" ? (p.username as string) : undefined;
  const password = present(p.password) && p.password !== "" ? (p.password as string) : undefined;
  try {
    return proxySettings(p.url, username, password);
  } catch (error) {
    throw new BadRequest((error as Error).message);
  }
}

function timeout(body: Body) {
  // Upstream: missing or < 1 means 60000. Values above the server maximum are clamped.
  const value = number(body.maxTimeout, "'maxTimeout'");
  const ms = value === undefined || value < 1 ? config.defaultTimeoutMs : value;
  return Math.min(ms, config.maxTimeoutMs);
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

export function parseCommand(input: unknown): Command {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new BadRequest("Request body must be a JSON object.");
  const body = input as Body;
  const cmd = body.cmd;
  if (!present(cmd)) throw new BadRequest("Request parameter 'cmd' is mandatory.");
  if (typeof cmd !== "string") throw new BadRequest(`Request parameter 'cmd' = '${JSON.stringify(cmd)}' is invalid.`);
  const warnings = legacy.filter(key => present(body[key]))
    .map(key => `Request parameter '${key}' was removed in FlareSolverr v2 and is ignored.`);

  switch (cmd) {
    case "sessions.list":
      return { cmd, warnings };
    case "sessions.destroy":
      return { cmd, session: sessionId(body), timeoutMs: timeout(body), warnings };
    case "sessions.create":
      return { cmd, session: sessionId(body), timeoutMs: timeout(body), proxy: proxy(body.proxy), warnings };
    case "request.get":
    case "request.post":
      break;
    default:
      throw new BadRequest(`Request parameter 'cmd' = '${cmd}' is invalid.`);
  }

  if (!present(body.url)) throw new BadRequest(`Request parameter 'url' is mandatory in '${cmd}' command.`);
  const url = httpUrl(body.url);
  let postData: string | undefined;
  if (cmd === "request.post") {
    if (!present(body.postData)) throw new BadRequest("Request parameter 'postData' is mandatory in 'request.post' command.");
    if (typeof body.postData !== "string") throw new BadRequest("'postData' must be a string.");
    postData = body.postData;
  } else if (present(body.postData)) {
    throw new BadRequest("Cannot use 'postBody' when sending a GET request.");
  }
  // Upstream supports the Turnstile tab count only for GET; POST silently ignores it.
  const tabs = cmd === "request.get" ? tabsTillVerify(body) : undefined;
  const waitInSeconds = number(body.waitInSeconds, "'waitInSeconds'") ?? 0;
  const ttlMinutes = number(body.session_ttl_minutes, "'session_ttl_minutes'") ?? 0;
  const strict = strictCompat();
  return {
    cmd,
    session: sessionId(body),
    ttlMinutes: Math.max(ttlMinutes, 0),
    timeoutMs: timeout(body),
    proxy: proxy(body.proxy),
    warnings,
    nav: {
      url: url.href,
      postData,
      cookies: strict ? [] : cookies(body.cookies, url),
      ...(strict && { seleniumCookies: seleniumCookies(body.cookies), strict }),
      ...(tabs !== undefined && { tabsTillVerify: tabs }),
      returnOnlyCookies: bool(body, "returnOnlyCookies"),
      returnScreenshot: bool(body, "returnScreenshot"),
      disableMedia: bool(body, "disableMedia", config.disableMedia),
      waitInSeconds: Math.max(waitInSeconds, 0),
    },
  };
}
