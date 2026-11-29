import { describe, expect, test } from "bun:test";
import { config, loadConfig, proxySettings } from "../src/config";
import { contextEmulation, pythonUnquote, upstreamFormFields, upstreamFormPage } from "../src/compat";
import { BadRequest, parseCommand } from "../src/validate";

const bad = (body: unknown, match: RegExp) => {
  expect(() => parseCommand(body)).toThrow(BadRequest);
  expect(() => parseCommand(body)).toThrow(match);
};
const nav = (body: Record<string, unknown>) => {
  const c = parseCommand({ cmd: "request.get", url: "https://example.com/a/b", ...body });
  if (!("nav" in c)) throw new Error("expected a request command");
  return c;
};

describe("parseCommand", () => {
  test("request.get defaults", () => {
    const c = parseCommand({ cmd: "request.get", url: "https://example.com" });
    expect(c).toMatchObject({
      cmd: "request.get", ttlMinutes: 0, timeoutMs: 60000, proxy: undefined, warnings: [],
      nav: { url: "https://example.com/", cookies: [], returnOnlyCookies: false, disableMedia: false, waitInSeconds: 0 },
    });
  });

  test("upstream error messages", () => {
    bad({}, /^Request parameter 'cmd' is mandatory\.$/);
    bad({ cmd: "request.bad" }, /^Request parameter 'cmd' = 'request.bad' is invalid\.$/);
    bad({ cmd: "request.get" }, /^Request parameter 'url' is mandatory in 'request.get' command\.$/);
    bad({ cmd: "request.post", url: "https://x" }, /^Request parameter 'postData' is mandatory in 'request.post' command\.$/);
    bad({ cmd: "request.get", url: "https://x", postData: "a" }, /^Cannot use 'postBody' when sending a GET request\.$/);
  });

  test("request.post takes postData", () => {
    const c = parseCommand({ cmd: "request.post", url: "https://example.com", postData: "a=1" });
    expect(c.cmd === "request.post" && c.nav.postData).toBe("a=1");
  });

  test("rejects invalid input", () => {
    bad(null, /JSON object/);
    bad([], /JSON object/);
    bad({ cmd: "request.get", url: "file:///etc/passwd" }, /http or https/);
    bad({ cmd: "request.get", url: "chrome://settings" }, /http or https/);
    bad({ cmd: "request.get", url: "not a url" }, /valid URL/);
    bad({ cmd: "request.get", url: "https://x", maxTimeout: "soon" }, /maxTimeout/);
    bad({ cmd: "request.get", url: "https://x", returnOnlyCookies: "yes" }, /boolean/);
    bad({ cmd: "request.get", url: "https://x", cookies: {} }, /array/);
    bad({ cmd: "request.get", url: "https://x", cookies: [{ value: "v" }] }, /name/);
    bad({ cmd: "request.get", url: "https://x", cookies: [{ name: "n", value: "v", sameSite: "sometimes" }] }, /sameSite/);
    bad({ cmd: "request.get", url: "https://x", cookies: [{ name: "n", value: "v", path: "a" }] }, /path/);
    expect(parseCommand({ cmd: "sessions.create", session: "a ü" })).toMatchObject({ session: "a ü" });
    bad({ cmd: "sessions.create", session: 123 }, /session/);
  });

  test("tabs_till_verify is parsed for GET and ignored for POST", () => {
    expect(nav({ tabs_till_verify: 3 }).nav.tabsTillVerify).toBe(3);
    expect(nav({ tabs_till_verify: "2" }).nav.tabsTillVerify).toBe(2);
    expect(nav({ tabs_till_verify: 0 }).nav.tabsTillVerify).toBe(0);
    expect(nav({ tabs_till_verify: null }).nav.tabsTillVerify).toBeUndefined();
    expect(nav({ tabs_till_verify: " " }).nav.tabsTillVerify).toBeUndefined();
    bad({ cmd: "request.get", url: "https://x", tabs_till_verify: 1.5 }, /non-negative integer/);
    bad({ cmd: "request.get", url: "https://x", tabs_till_verify: -1 }, /non-negative integer/);
    bad({ cmd: "request.get", url: "https://x", tabs_till_verify: "soon" }, /tabs_till_verify/);
    const posted = parseCommand({ cmd: "request.post", url: "https://x", postData: "a=1", tabs_till_verify: 2 });
    expect(posted.cmd === "request.post" && posted.nav.tabsTillVerify).toBeUndefined();
    expect(posted.warnings).toEqual([]);
  });

  test("legacy v1 fields are accepted with a warning", () => {
    const c = nav({ headers: { a: "b" }, userAgent: "x", returnRawHtml: true, download: false });
    expect(c.warnings).toHaveLength(4);
    expect(c.warnings[0]).toContain("'headers' was removed in FlareSolverr v2");
  });

  test("maxTimeout: upstream default for missing/<1, numeric strings, server clamp", () => {
    expect(nav({ maxTimeout: 0 }).timeoutMs).toBe(60000);
    expect(nav({ maxTimeout: -5 }).timeoutMs).toBe(60000);
    expect(nav({ maxTimeout: "2500" }).timeoutMs).toBe(2500);
    expect(nav({ maxTimeout: 300000 }).timeoutMs).toBe(300000); // longer than Bun's 255 s idle cap
    expect(nav({ maxTimeout: 10_000_000 }).timeoutMs).toBe(10_000_000);
    expect(nav({ maxTimeout: 2 ** 32 }).timeoutMs).toBe(2 ** 31 - 1);
  });

  test("waitInSeconds and booleans are coerced like upstream clients send them", () => {
    const c = nav({ waitInSeconds: "2", returnOnlyCookies: "true", returnScreenshot: 1, disableMedia: "False" });
    expect(c.nav).toMatchObject({ waitInSeconds: 2, returnOnlyCookies: true, returnScreenshot: true, disableMedia: false });
    // A wait longer than the deadline is not rejected; the deadline ends the request, as upstream.
    expect(nav({ maxTimeout: 1000, waitInSeconds: 5 }).nav.waitInSeconds).toBe(5);
  });

  test("cookies without domain are host-only at the root, or at an explicit path", () => {
    const c = nav({
      cookies: [
        { name: "a", value: "1" },
        { name: "b", value: "2", path: "/a", secure: true, httpOnly: "true" },
        { name: "c", value: "3", path: "/a/", sameSite: "lax" },
        { name: "d", value: "4", domain: ".example.com", expires: -1, sameSite: "None", secure: true },
        { name: "e", value: "5", domain: "example.com", path: "/x", expiry: 1900000000, size: 9, session: false },
        { name: "f", value: "6", url: "https://example.com/p/q", expires: "1900000000.5" },
      ],
    });
    expect(c.nav.cookies).toEqual([
      { name: "a", value: "1", domain: "example.com", path: "/", secure: false },
      { name: "b", value: "2", domain: "example.com", path: "/a", secure: true, httpOnly: true },
      { name: "c", value: "3", domain: "example.com", path: "/a/", secure: false, sameSite: "Lax" },
      { name: "d", value: "4", domain: ".example.com", path: "/", secure: true, sameSite: "None" },
      { name: "e", value: "5", domain: "example.com", path: "/x", secure: false, expires: 1900000000 },
      { name: "f", value: "6", domain: "example.com", path: "/p/", secure: true, expires: 1900000000.5 },
    ]);
  });

  test("cookie paths and secure flags survive HTTP/HTTPS and explicit URL inputs", () => {
    const { nav: request } = nav({
      cookies: [
        { name: "a", value: "1", path: "//literal/path", secure: false },
        { name: "b", value: "2", url: "http://example.com/x", secure: true },
        { name: "c", value: "3", url: "https://example.com/x", secure: false },
      ],
    });
    expect(request.cookies.map(c => [c.domain, c.path, c.secure])).toEqual([
      ["example.com", "//literal/path", false], ["example.com", "/", true], ["example.com", "/", false],
    ]);
    for (const key of ["domain", "url"]) {
      expect(() => nav({ cookies: [{ name: "x", value: "1", [key]: 123 }] })).toThrow(key);
    }
  });

  test("proxy: explicit, all-null (Prowlarr), empty, and invalid", () => {
    expect(nav({ proxy: { url: "http://127.0.0.1:8888" } }).proxy).toEqual({ server: "http://127.0.0.1:8888" });
    expect(nav({ proxy: { url: "http://p:3128", username: "u", password: "p" } }).proxy)
      .toEqual({ server: "http://p:3128", username: "u", password: "p" });
    expect(nav({ proxy: { url: "socks5://p:1080" } }).proxy).toEqual({ server: "socks5://p:1080" });
    expect(nav({ proxy: { url: null, username: null, password: null } }).proxy).toBeUndefined();
    expect(nav({ proxy: {} }).proxy).toBeUndefined();
    expect(nav({ proxy: { url: "" } }).proxy).toBeUndefined();
    expect(nav({ proxy: null }).proxy).toBeUndefined();
    bad({ cmd: "request.get", url: "https://x", proxy: "http://p" }, /proxy/);
    bad({ cmd: "request.get", url: "https://x", proxy: { url: "127.0.0.1:8888" } }, /scheme/);
    bad({ cmd: "request.get", url: "https://x", proxy: { url: "ftp://p" } }, /socks4/);
    bad({ cmd: "request.get", url: "https://x", proxy: { url: "http://u:p@p:1" } }, /credentials/);
    bad({ cmd: "request.get", url: "https://x", proxy: { url: "socks5://p:1", username: "u" } }, /SOCKS/);
    bad({ cmd: "request.get", url: "https://x", proxy: { url: "http://p:1", password: 5 } }, /password/);
    expect(parseCommand({ cmd: "sessions.create", proxy: { url: "https://p:8443" } })).toMatchObject({ proxy: { server: "https://p:8443" } });
  });

  test("sessions commands", () => {
    expect(parseCommand({ cmd: "sessions.list" })).toEqual({ cmd: "sessions.list", warnings: [] });
    expect(parseCommand({ cmd: "sessions.create" })).toMatchObject({ cmd: "sessions.create", session: undefined });
    expect(parseCommand({ cmd: "sessions.destroy", session: "abc" })).toMatchObject({ cmd: "sessions.destroy", session: "abc", timeoutMs: 60000 });
    expect(parseCommand({ cmd: "sessions.destroy" })).toMatchObject({ cmd: "sessions.destroy", session: undefined });
  });
});

describe("config", () => {
  test("upstream environment variables", () => {
    const c = loadConfig({ PROXY_URL: "http://proxy:3128", PROXY_USERNAME: "u", PROXY_PASSWORD: "p", DISABLE_MEDIA: "TRUE", PROMETHEUS_ENABLED: "true" });
    expect(c.defaultProxy).toEqual({ server: "http://proxy:3128", username: "u", password: "p" });
    expect(c.disableMedia).toBe(true);
    expect(c.prometheusEnabled).toBe(true);
    expect(c.prometheusPort).toBe(8192);
    expect(loadConfig({ PROXY_URL: "socks4://proxy:1080" }).defaultProxy).toEqual({ server: "socks4://proxy:1080" });
    expect(loadConfig({}).defaultProxy).toBeUndefined();
    expect(loadConfig({ DISABLE_MEDIA: "1" }).disableMedia).toBe(false); // upstream: only "true" is true
    expect(loadConfig({ MAX_TIMEOUT_MS: "900000" }).maxTimeoutMs).toBe(900000);
  });

  test("CAPTCHA_SOLVER is accepted for compatibility; Turnstile uses tabs_till_verify", () => {
    expect(loadConfig({ CAPTCHA_SOLVER: "hcaptcha-solver" }).warnings).toEqual([expect.stringContaining("CAPTCHA_SOLVER")]);
    expect(loadConfig({ CAPTCHA_SOLVER: "none" }).warnings).toEqual([]);
    expect(loadConfig({ CAPTCHA_SOLVER: " NONE " }).warnings).toEqual([]);
    expect(loadConfig({}).warnings).toEqual([]);
    expect(() => loadConfig({ PROXY_URL: "nope" })).toThrow(/PROXY_URL/);
  });

  test("BROWSER_WAIT_TIMEOUT is upstream's per-attempt challenge wait in seconds", () => {
    expect(loadConfig({}).browserWaitTimeoutMs).toBe(1000);
    expect(loadConfig({ BROWSER_WAIT_TIMEOUT: "5" }).browserWaitTimeoutMs).toBe(5000);
    expect(loadConfig({ BROWSER_WAIT_TIMEOUT: "0" }).browserWaitTimeoutMs).toBe(0);
    expect(() => loadConfig({ BROWSER_WAIT_TIMEOUT: "-1" })).toThrow(/BROWSER_WAIT_TIMEOUT/);
  });

  test("proxySettings keeps only scheme and host", () => {
    expect(proxySettings("http://proxy:3128/ignored")).toEqual({ server: "http://proxy:3128" });
    expect(proxySettings("http://proxy:3128", "u")).toEqual({ server: "http://proxy:3128", username: "u", password: "" });
  });
});

describe("Chrome context emulation", () => {
  test("only the HeadlessChrome token is normalized for adapter-owned contexts", () => {
    const headless = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36";
    const regular = headless.replace("HeadlessChrome/", "Chrome/");
    expect(contextEmulation(headless).userAgent).toBe(regular);
    expect(contextEmulation(regular).userAgent).toBeUndefined();
    expect(contextEmulation("CustomBrowser/1.0").userAgent).toBeUndefined();
    expect(contextEmulation().userAgent).toBeUndefined();
  });
});

describe("strict compatibility parsing", () => {
  const strictly = <T>(run: () => T) => {
    const saved = config.strictCompat;
    config.strictCompat = true;
    try {
      return run();
    } finally {
      config.strictCompat = saved;
    }
  };

  test("default mode is unchanged and not strict", () => {
    const c = nav({ cookies: [{ name: "a", value: "1" }] });
    expect(c.nav.strict).toBeUndefined();
    expect(c.nav.seleniumCookies).toBeUndefined();
    expect(c.nav.cookies).toHaveLength(1);
  });

  test("cookies are kept as Selenium add_cookie inputs; only expiry sets a lifetime", () => strictly(() => {
    const c = nav({
      cookies: [
        { name: "a", value: "1" },
        { name: "b", value: "2", domain: ".example.com", path: "/x", secure: "true", httpOnly: 1, sameSite: "lax", expiry: "1900000000" },
        { name: "c", value: "3", expires: 1900000000, size: 9, session: false, domain: "", path: "" },
      ],
    }).nav;
    expect(c.strict).toBe(true);
    expect(c.cookies).toEqual([]);
    expect(c.seleniumCookies).toEqual([
      { name: "a", value: "1" },
      { name: "b", value: "2", domain: ".example.com", path: "/x", secure: true, httpOnly: true, sameSite: "Lax", expiry: 1900000000 },
      { name: "c", value: "3" },
    ]);
    expect(() => nav({ cookies: [{ value: "1" }] })).toThrow(/name/);
    expect(() => nav({ cookies: [{ name: "x", value: "1", domain: 5 }] })).toThrow(/domain/);
    expect(() => nav({ cookies: [{ name: "x", value: "1", sameSite: "sometimes" }] })).toThrow(/sameSite/);
  }));
});

describe("upstream request.post form", () => {
  test("Python unquote semantics", () => {
    expect(pythonUnquote("a+b%20c%zz%4%E2%82%AC%FF")).toBe("a+b c%zz%4€�");
  });

  test("fields: leading ?, split on first =, no + to space, submit skipped, blank pairs kept", () => {
    expect(upstreamFormFields("?a=1&b=two+words&submit=go&c=x=y&d&&e=%26")).toEqual([
      ["a", "1"], ["b", "two+words"], ["c", "x=y"], ["d", ""], ["", ""], ["e", "&"],
    ]);
    expect(upstreamFormFields("")).toEqual([["", ""]]);
    expect(upstreamFormFields("?")).toEqual([["", ""]]);
  });

  test("the form page is upstream's markup, without the unescaped action", () => {
    expect(decodeURIComponent(upstreamFormPage('q=a"b'))).toBe(
      'data:text/html;charset=utf-8,<!DOCTYPE html><html><body><form id="hackForm" method="POST">'
      + '<input type="text" name="q" value="a&quot;b"><br></form></body></html>');
  });
});
