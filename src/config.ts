import { resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };

type Env = Record<string, string | undefined>;

/** A decimal integer setting. Surrounding whitespace is ignored; blank means unset (never 0). */
function int(env: Env, name: string, fallback: number, min: number) {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const value = /^[+-]?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}.`);
  return value;
}

/** FlareSolverr-style boolean: only the string "true" (any case) is true. */
function flag(env: Env, name: string, fallback = false) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw.toLowerCase() === "true";
}

/** Strict boolean for this adapter's own flags: "true" or "false" (any case); anything else is an error. */
function strictFlag(env: Env, name: string, fallback = false) {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be 'true' or 'false'.`);
}

/**
 * Turn a POSIX locale (LANG=en_US.UTF-8, de_DE@euro, en_GB) into a BCP 47 tag (en-US) for Chrome.
 * C, POSIX and unparsable values mean "no locale": Chrome keeps its own default.
 */
export function normalizeLocale(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const base = raw.trim().split(":")[0].split("@")[0].split(".")[0];
  if (!base || base === "C" || base === "POSIX") return undefined;
  try {
    return Intl.getCanonicalLocales(base.replace(/_/g, "-"))[0];
  } catch {
    return undefined;
  }
}

/** Validate an IANA time zone (TZ=Europe/London, :Europe/London, /usr/share/zoneinfo/Europe/London). */
export function normalizeTimezone(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let id = raw.trim().replace(/^:/, "");
  const zoneinfo = id.indexOf("zoneinfo/");
  if (id.startsWith("/") && zoneinfo >= 0) id = id.slice(zoneinfo + "zoneinfo/".length);
  if (!id) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: id }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function testUrl(env: Env) {
  const raw = env.TEST_URL?.trim();
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("TEST_URL is not a valid URL; include the scheme, e.g. https://www.google.com.");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error("TEST_URL must be an http:// or https:// URL.");
  }
  return parsed.href;
}

/** Upstream's LOG_FILE, resolved against the working directory. Empty or "none" disables it. */
function logFile(env: Env) {
  const raw = env.LOG_FILE?.trim();
  if (!raw || raw.toLowerCase() === "none") return undefined;
  return resolve(raw);
}

export interface ProxySettings { server: string; username?: string; password?: string }

/** Parse a FlareSolverr proxy URL (http, https, socks4, socks5) into Playwright proxy settings. */
export function proxySettings(url: string, username?: string, password?: string, where = "proxy.url"): ProxySettings {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`'${where}' is not a valid URL; include the scheme, e.g. http://127.0.0.1:8888.`);
  }
  if (!["http:", "https:", "socks4:", "socks5:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error(`'${where}' must be an http://, https://, socks4:// or socks5:// URL with a host.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`'${where}' must not embed credentials; use the 'username' and 'password' fields.`);
  }
  const auth = username !== undefined || password !== undefined;
  if (auth && parsed.protocol.startsWith("socks")) {
    throw new Error("Chrome does not support authentication for SOCKS proxies.");
  }
  return {
    server: `${parsed.protocol}//${parsed.host}`,
    ...(auth && { username: username ?? "", password: password ?? "" }),
  };
}

export const MAX_DEADLINE_MS = 2 ** 31 - 1; // setTimeout's limit (~24.8 days).

export function loadConfig(env: Env = process.env) {
  // Non-fatal notes, logged once at startup (the logger depends on this config).
  const warnings: string[] = [];
  const captchaSolver = env.CAPTCHA_SOLVER?.trim().toLowerCase();
  if (captchaSolver && captchaSolver !== "none") {
    warnings.push(
      `CAPTCHA_SOLVER=${JSON.stringify(env.CAPTCHA_SOLVER?.trim())} is accepted for compatibility, but FlareSolverr v3.5.2 has no working external captcha solvers. ` +
      "Embedded Turnstile tokens are returned only when a request sets 'tabs_till_verify'.",
    );
  }
  const proxyUrl = env.PROXY_URL || undefined;
  const host = env.HOST || "127.0.0.1";
  const locale = normalizeLocale(env.LANG);
  if (env.LANG?.trim() && !locale && !/^(C|POSIX)([.@]|$)/.test(env.LANG.trim())) {
    warnings.push(`LANG=${JSON.stringify(env.LANG)} is not a recognizable locale; Chrome's default language is used.`);
  }
  const timezoneId = normalizeTimezone(env.TZ);
  if (env.TZ?.trim() && !timezoneId) {
    warnings.push(`TZ=${JSON.stringify(env.TZ)} is not a valid IANA time zone (e.g. Europe/London); Chrome's default time zone is used.`);
  }
  if (env.HEADLESS?.trim() && env.HEADLESS.trim().toLowerCase() !== "true") {
    warnings.push("HEADLESS has no effect: Chrome is launched and owned by Karakeep, not by this service.");
  }
  return {
    host,
    port: int(env, "PORT", 8191, 0),
    chromeEndpoint: env.CHROME_ENDPOINT || "http://127.0.0.1:9222",
    maxConcurrency: int(env, "MAX_CONCURRENCY", 2, 1),
    maxSessions: int(env, "MAX_SESSIONS", 10, 1),
    defaultTimeoutMs: int(env, "DEFAULT_TIMEOUT_MS", 60000, 1),
    // The runtime timer range is the default limit. Operators may configure a shorter deadline.
    maxTimeoutMs: Math.min(int(env, "MAX_TIMEOUT_MS", MAX_DEADLINE_MS, 1), MAX_DEADLINE_MS),
    maxBodyBytes: int(env, "MAX_BODY_BYTES", 1 << 20, 1024),
    // Upstream FlareSolverr settings that apply to an adapter over an existing Chrome.
    defaultProxy: proxyUrl
      ? proxySettings(proxyUrl, env.PROXY_USERNAME || undefined, env.PROXY_PASSWORD || undefined, "PROXY_URL")
      : undefined,
    disableMedia: flag(env, "DISABLE_MEDIA"),
    /** Upstream's per-attempt challenge wait, in milliseconds (BROWSER_WAIT_TIMEOUT is in seconds). */
    browserWaitTimeoutMs: Math.min(int(env, "BROWSER_WAIT_TIMEOUT", 1, 0) * 1000, MAX_DEADLINE_MS),
    logLevel: (env.LOG_LEVEL || "info").toLowerCase(),
    logHtml: flag(env, "LOG_HTML"),
    prometheusEnabled: flag(env, "PROMETHEUS_ENABLED"),
    prometheusPort: int(env, "PROMETHEUS_PORT", 8192, 0),
    prometheusHost: env.PROMETHEUS_HOST || host,
    logFile: logFile(env),
    // Adapter settings.
    /** FLARESOLVERR_STRICT_COMPAT: opt in to upstream-exact behavior where the adapter otherwise differs. */
    strictCompat: strictFlag(env, "FLARESOLVERR_STRICT_COMPAT"),
    /** BCP 47 tag from LANG (upstream passes LANG to Chrome as --accept-lang); undefined keeps Chrome's default. */
    locale,
    /** Validated IANA zone from TZ; undefined keeps Chrome's default. */
    timezoneId,
    /** TEST_URL: optional startup self-test, one ordinary navigation in an isolated context. */
    testUrl: testUrl(env),
    /**
     * IGNORE_CERTIFICATE_ERRORS: opt-in, off by default. Adapter-owned tabs ignore TLS certificate errors
     * (Playwright's per-tab Security.setIgnoreCertificateErrors); Karakeep's tabs keep verification.
     */
    ignoreCertificateErrors: strictFlag(env, "IGNORE_CERTIFICATE_ERRORS"),
    warnings,
  };
}

export type Config = ReturnType<typeof loadConfig>;
export const config = loadConfig();

/** The FlareSolverr release whose v1 API this adapter targets. Reported as `version` so clients can parse it. */
export const compatVersion = "3.5.2";
/** This adapter's own implementation version. */
export const adapterVersion: string = pkg.version;
export const adapterName = "karakeep-flaresolverr";
