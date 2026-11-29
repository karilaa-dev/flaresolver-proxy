import pkg from "../package.json" with { type: "json" };

type Env = Record<string, string | undefined>;

function int(env: Env, name: string, fallback: number, min: number) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}.`);
  return value;
}

/** FlareSolverr-style boolean: only the string "true" (any case) is true. */
function flag(env: Env, name: string, fallback = false) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw.toLowerCase() === "true";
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
  const captchaSolver = env.CAPTCHA_SOLVER?.trim().toLowerCase();
  if (captchaSolver && captchaSolver !== "none") {
    throw new Error("CAPTCHA_SOLVER is not supported: this service never solves CAPTCHAs or challenges. Unset it.");
  }
  const proxyUrl = env.PROXY_URL || undefined;
  const host = env.HOST || "127.0.0.1";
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
    logLevel: (env.LOG_LEVEL || "info").toLowerCase(),
    logHtml: flag(env, "LOG_HTML"),
    prometheusEnabled: flag(env, "PROMETHEUS_ENABLED"),
    prometheusPort: int(env, "PROMETHEUS_PORT", 8192, 0),
    prometheusHost: env.PROMETHEUS_HOST || host,
  };
}

export const config = loadConfig();

/** The FlareSolverr release whose v1 API this adapter targets. Reported as `version` so clients can parse it. */
export const compatVersion = "3.5.2";
/** This adapter's own implementation version. */
export const adapterVersion: string = pkg.version;
export const adapterName = "karakeep-flaresolverr";
