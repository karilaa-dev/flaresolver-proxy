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
    expect(parseCommand({ cmd: "sessions.create", session: 123 })).toMatchObject({ session: 123 });
    bad({ cmd: "sessions.create", session: true }, /'session' must be a string or a number/);
    bad({ cmd: "sessions.create", session: ["a"] }, /'session' must be a string or a number/);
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
    const settings = (proxy: unknown) => nav({ proxy }).proxy?.settings();
    expect(settings({ url: "http://127.0.0.1:8888" })).toEqual({ server: "http://127.0.0.1:8888" });
    expect(settings({ url: "http://p:3128", username: "u", password: "p" })).toEqual({ server: "http://p:3128", username: "u", password: "p" });
    expect(settings({ url: "socks5://p:1080" })).toEqual({ server: "socks5://p:1080" });
    expect(nav({ proxy: { url: null, username: null, password: null } }).proxy).toBeUndefined();
    expect(nav({ proxy: {} }).proxy).toBeUndefined();
    expect(nav({ proxy: { url: "" } }).proxy).toBeUndefined();
    expect(nav({ proxy: null }).proxy).toBeUndefined();
    const invalid = (proxy: unknown, match: RegExp) => {
      const choice = nav({ proxy }).proxy; // parsing the command never fails on a proxy
      expect(() => choice!.settings()).toThrow(BadRequest);
      expect(() => choice!.settings()).toThrow(match);
    };
    invalid("http://p", /proxy/);
    invalid({ url: "127.0.0.1:8888" }, /scheme/);
    invalid({ url: "ftp://p" }, /socks4/);
    invalid({ url: "http://u:p@p:1" }, /credentials/);
    invalid({ url: "socks5://p:1", username: "u" }, /SOCKS/);
    invalid({ url: "http://p:1", password: 5 }, /password/);
    invalid({ url: 5 }, /proxy.url/);
    const create = parseCommand({ cmd: "sessions.create", proxy: { url: "https://p:8443" } });
    expect(create.cmd === "sessions.create" && create.proxy?.settings()).toEqual({ server: "https://p:8443" });
    // A malformed proxy on a duplicate create or an existing session is never parsed (see server tests).
    expect(() => parseCommand({ cmd: "sessions.create", session: "s", proxy: { url: "invalid-malformed-url" } })).not.toThrow();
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
        { name: "b", value: "2", domain: ".example.com", path: "/x", secure: true, httpOnly: false, sameSite: "Lax", expiry: 1900000000 },
        { name: "c", value: "3", expires: 1900000000, size: 9, session: false, domain: "", path: "" },
        { name: "d", value: "4", expiry: 0 },
      ],
    }).nav;
    expect(c.strict).toBe(true);
    expect(c.cookies).toEqual([]);
    expect(c.seleniumCookies).toEqual([
      { name: "a", value: "1" },
      { name: "b", value: "2", domain: ".example.com", path: "/x", secure: true, httpOnly: false, sameSite: "Lax", expiry: 1900000000 },
      { name: "c", value: "3" },
      { name: "d", value: "4", expiry: 0 },
    ]);
  }));

  test("strict cookies need Selenium's exact types, with upstream's messages, before anything is navigated", () => strictly(() => {
    const message = (cookie: unknown) => {
      try {
        nav({ cookies: [{ name: "ok", value: "1" }, cookie] });
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequest);
        return (error as Error).message;
      }
      throw new Error("expected a rejection");
    };
    const prefix = "Error solving the challenge. ";
    expect(message({ name: "", value: "v" })).toBe(`${prefix}Cookie name cannot be empty`);
    expect(message({ name: "  ", value: "v" })).toBe(`${prefix}Cookie name cannot be empty`);
    expect(message({ value: "v" })).toBe(`${prefix}Message: invalid argument: missing 'name'`);
    expect(message({ name: 5, value: "v" })).toBe(`${prefix}Message: invalid argument: missing 'name'`);
    expect(message({ name: "n", value: 1 })).toBe(`${prefix}Message: invalid argument: missing 'value'`);
    expect(message({ name: "n", value: "v", sameSite: "lax" })).toBe(`${prefix}Message: invalid argument: invalid 'sameSite'`);
    expect(message({ name: "n", value: "v", sameSite: null })).toBe(`${prefix}Message: invalid argument: invalid 'sameSite'`);
    expect(message({ name: "n", value: "v", httpOnly: "false" })).toBe(`${prefix}Message: invalid argument: invalid 'httpOnly'`);
    expect(message({ name: "n", value: "v", secure: 1 })).toBe(`${prefix}Message: invalid argument: invalid 'secure'`);
    expect(message({ name: "n", value: "v", path: null })).toBe(`${prefix}Message: invalid argument: invalid 'path'`);
    expect(message({ name: "n", value: "v", domain: 5 })).toBe(`${prefix}Message: invalid argument: invalid 'domain'`);
    for (const expiry of [1.5, "1900000000", -1, true, null]) {
      expect(message({ name: "n", value: "v", expiry })).toBe(`${prefix}Message: invalid argument: invalid 'expiry'`);
    }
    expect(message("x")).toBe(`${prefix}cookies[1] must be an object.`);
    expect(() => nav({ cookies: { name: "a" } })).toThrow(`${prefix}'cookies' must be an array.`);
    expect(nav({ cookies: {} }).nav.seleniumCookies).toEqual([]);
    expect(nav({ cookies: "" }).nav.seleniumCookies).toEqual([]);
  }));

  test("upstream's controller order and int() semantics for maxTimeout", () => strictly(() => {
    const err = (body: Record<string, unknown>) => {
      try { parseCommand(body); } catch (error) { return (error as Error).message; }
      return "ok";
    };
    // maxTimeout is checked for every command, before cmd dispatch.
    expect(err({ cmd: "sessions.list", maxTimeout: "x" })).toBe("invalid literal for int() with base 10: 'x'");
    expect(err({ cmd: "bogus", maxTimeout: "150.9" })).toBe("invalid literal for int() with base 10: '150.9'");
    expect(err({ maxTimeout: "x" })).toBe("Request parameter 'cmd' is mandatory.");
    expect(err({ cmd: "sessions.list", maxTimeout: [1] })).toBe("int() argument must be a string, a bytes-like object or a real number, not 'list'");
    expect(nav({ maxTimeout: 150.9 }).timeoutMs).toBe(150);
    expect(nav({ maxTimeout: true }).timeoutMs).toBe(1);
    expect(nav({ maxTimeout: false }).timeoutMs).toBe(60000);
    expect(nav({ maxTimeout: " 2_500 " }).timeoutMs).toBe(2500);
    expect(nav({ maxTimeout: -3 }).timeoutMs).toBe(60000);
    expect(nav({ maxTimeout: 2 ** 40 }).timeoutMs).toBe(2 ** 31 - 1);
    // request.post checks postData before url.
    expect(err({ cmd: "request.post" })).toBe("Request parameter 'postData' is mandatory in 'request.post' command.");
    expect(err({ cmd: "request.post", postData: "a=1" })).toBe("Request parameter 'url' is mandatory in 'request.post' command.");
    expect(err({ cmd: true })).toBe("Request parameter 'cmd' = 'True' is invalid.");
    expect(err({ cmd: ["a", 1] })).toBe("Request parameter 'cmd' = '['a', 1]' is invalid.");
  }));

  test("Python truthiness for flags and upstream's typed wait and TTL", () => strictly(() => {
    expect(nav({ returnOnlyCookies: "false" }).nav.returnOnlyCookies).toBe(true);
    expect(nav({ returnOnlyCookies: 0, returnScreenshot: [1] }).nav).toMatchObject({ returnOnlyCookies: false, returnScreenshot: true });
    expect(nav({ disableMedia: "" }).nav.disableMedia).toBe(false);
    expect(nav({ disableMedia: null }).nav.disableMedia).toBe(config.disableMedia);
    expect(nav({ waitInSeconds: true }).nav.waitInSeconds).toBe(1);
    expect(nav({ waitInSeconds: -2 }).nav.waitInSeconds).toBe(0);
    expect(nav({ waitInSeconds: "" }).nav.waitInSeconds).toBe(0);
    expect(() => nav({ waitInSeconds: "0.02" })).toThrow("Error solving the challenge. '>' not supported between instances of 'str' and 'int'");
    // Upstream never evaluates the wait for returnOnlyCookies.
    expect(nav({ waitInSeconds: "2", returnOnlyCookies: true }).nav.waitInSeconds).toBe(0);
    expect(nav({ session: "s", session_ttl_minutes: -1 }).ttlMinutes).toBe(-1);
    expect(nav({ session: "s", session_ttl_minutes: true }).ttlMinutes).toBe(1);
    expect(() => nav({ session: "s", session_ttl_minutes: "5" }))
      .toThrow("Error solving the challenge. unsupported type for timedelta minutes component: str");
    // Without a session upstream never reads the TTL.
    expect(nav({ session_ttl_minutes: "5" }).ttlMinutes).toBe(0);
  }));

  test("session IDs: strings and numbers, falsy means none, unhashable values fail as upstream", () => strictly(() => {
    expect(nav({ session: 7142 }).session).toBe(7142);
    expect(nav({ session: "7142" }).session).toBe("7142");
    for (const none of [0, false, "", null]) expect(nav({ session: none }).session).toBeUndefined();
    expect(parseCommand({ cmd: "sessions.create", session: 0 })).toMatchObject({ session: undefined });
    expect(() => parseCommand({ cmd: "sessions.destroy", session: ["a"] })).toThrow(/^unhashable type: 'list'$/);
    expect(() => nav({ session: { a: 1 } })).toThrow("Error solving the challenge. unhashable type: 'dict'");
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

  test("a leading byte-order mark survives unquoting, as Python's utf-8 codec keeps it", () => {
    expect(pythonUnquote("%EF%BB%BFx")).toBe("\uFEFFx");
    expect(upstreamFormFields("a=%EF%BB%BFx&%EF%BB%BFb=1")).toEqual([["a", "\uFEFFx"], ["\uFEFFb", "1"]]);
  });

  test("the form page is upstream's markup, without the unescaped action", () => {
    expect(decodeURIComponent(upstreamFormPage('q=a"b'))).toBe(
      'data:text/html;charset=utf-8,<!DOCTYPE html><html><body><form id="hackForm" method="POST">'
      + '<input type="text" name="q" value="a&quot;b"><br></form></body></html>');
  });
});
