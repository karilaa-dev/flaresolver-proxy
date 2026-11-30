/** Operator settings, LOG_FILE, the TEST_URL self-test and process boot/shutdown. Never contacts external hosts. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig, normalizeLocale, normalizeTimezone } from "../src/config";
import { createLogger, formatLine, log } from "../src/log";
import { probeChrome, redactText, redactUrl, runStartupSelfTest, selfTest } from "../src/startup";

const dir = mkdtempSync(join(tmpdir(), "flaresolverr-settings-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("FLARESOLVERR_STRICT_COMPAT", () => {
  test("is opt-in and strictly true/false", () => {
    expect(loadConfig({}).strictCompat).toBe(false);
    expect(loadConfig({ FLARESOLVERR_STRICT_COMPAT: "" }).strictCompat).toBe(false);
    expect(loadConfig({ FLARESOLVERR_STRICT_COMPAT: "true" }).strictCompat).toBe(true);
    expect(loadConfig({ FLARESOLVERR_STRICT_COMPAT: " TRUE " }).strictCompat).toBe(true);
    expect(loadConfig({ FLARESOLVERR_STRICT_COMPAT: "false" }).strictCompat).toBe(false);
    expect(() => loadConfig({ FLARESOLVERR_STRICT_COMPAT: "1" })).toThrow("FLARESOLVERR_STRICT_COMPAT must be 'true' or 'false'.");
    expect(() => loadConfig({ FLARESOLVERR_STRICT_COMPAT: "yes" })).toThrow();
  });
});

describe("LANG", () => {
  test("POSIX locale strings become BCP 47 tags", () => {
    expect(normalizeLocale("en_US.UTF-8")).toBe("en-US");
    expect(normalizeLocale("en_GB")).toBe("en-GB");
    expect(normalizeLocale("de_DE@euro")).toBe("de-DE");
    expect(normalizeLocale("pt_BR.utf8@x")).toBe("pt-BR");
    expect(normalizeLocale("fr")).toBe("fr");
    expect(normalizeLocale("zh_Hant_TW.UTF-8")).toBe("zh-Hant-TW");
    expect(normalizeLocale("en_US:en")).toBe("en-US");
  });

  test("C, POSIX, empty and junk leave the locale unset", () => {
    for (const value of [undefined, "", "C", "C.UTF-8", "POSIX", "!!", "en_US_x_toolongsubtag1"]) {
      expect(normalizeLocale(value)).toBeUndefined();
    }
  });

  test("config field and startup notes", () => {
    expect(loadConfig({ LANG: "en_US.UTF-8" })).toMatchObject({ locale: "en-US", warnings: [] });
    expect(loadConfig({ LANG: "C.UTF-8" })).toMatchObject({ locale: undefined, warnings: [] });
    expect(loadConfig({}).locale).toBeUndefined();
    const junk = loadConfig({ LANG: "!!" });
    expect(junk.locale).toBeUndefined();
    expect(junk.warnings).toEqual([expect.stringContaining("LANG=\"!!\" is not a recognizable locale")]);
  });
});

describe("TZ", () => {
  test("accepts IANA zones in their common spellings", () => {
    expect(normalizeTimezone("Europe/London")).toBe("Europe/London");
    expect(normalizeTimezone(":Europe/London")).toBe("Europe/London");
    expect(normalizeTimezone("/usr/share/zoneinfo/America/New_York")).toBe("America/New_York");
    expect(normalizeTimezone("UTC")).toBe("UTC");
    expect(normalizeTimezone("europe/london")).toBe("Europe/London");
  });

  test("rejects anything else with a startup note", () => {
    expect(normalizeTimezone("Mars/Olympus")).toBeUndefined();
    expect(normalizeTimezone("")).toBeUndefined();
    const bad = loadConfig({ TZ: "Mars/Olympus" });
    expect(bad.timezoneId).toBeUndefined();
    expect(bad.warnings).toEqual([expect.stringContaining("TZ=\"Mars/Olympus\" is not a valid IANA time zone")]);
    expect(loadConfig({ TZ: "Asia/Tokyo" })).toMatchObject({ timezoneId: "Asia/Tokyo", warnings: [] });
  });
});

describe("numeric settings", () => {
  test("whitespace is ignored and blank means unset, never zero", () => {
    expect(loadConfig({ PORT: " " }).port).toBe(8191);
    expect(loadConfig({ PORT: " 8200 " }).port).toBe(8200);
    expect(loadConfig({ PROMETHEUS_PORT: "\t" }).prometheusPort).toBe(8192);
    expect(loadConfig({ BROWSER_WAIT_TIMEOUT: "  " }).browserWaitTimeoutMs).toBe(1000);
    expect(loadConfig({ MAX_CONCURRENCY: " 3" }).maxConcurrency).toBe(3);
    for (const value of ["1e3", "0x10", "1.5", "12abc", "١٢"]) {
      expect(() => loadConfig({ MAX_SESSIONS: value })).toThrow("MAX_SESSIONS must be an integer >= 1.");
    }
    expect(() => loadConfig({ MAX_CONCURRENCY: "0" })).toThrow("MAX_CONCURRENCY must be an integer >= 1.");
  });

  test("IGNORE_CERTIFICATE_ERRORS is an opt-in adapter flag", () => {
    expect(loadConfig({}).ignoreCertificateErrors).toBe(false);
    expect(loadConfig({ IGNORE_CERTIFICATE_ERRORS: "true" }).ignoreCertificateErrors).toBe(true);
    expect(() => loadConfig({ IGNORE_CERTIFICATE_ERRORS: "1" })).toThrow("IGNORE_CERTIFICATE_ERRORS must be 'true' or 'false'.");
  });
});

describe("other upstream settings", () => {
  test("TEST_URL must be http(s)", () => {
    expect(loadConfig({}).testUrl).toBeUndefined();
    expect(loadConfig({ TEST_URL: " " }).testUrl).toBeUndefined();
    expect(loadConfig({ TEST_URL: "https://www.google.com" }).testUrl).toBe("https://www.google.com/");
    expect(() => loadConfig({ TEST_URL: "www.google.com" })).toThrow("TEST_URL is not a valid URL");
    expect(() => loadConfig({ TEST_URL: "file:///etc/passwd" })).toThrow("TEST_URL must be an http:// or https:// URL.");
  });

  test("LOG_FILE resolves against the working directory; empty or none disables it", () => {
    expect(loadConfig({}).logFile).toBeUndefined();
    expect(loadConfig({ LOG_FILE: "none" }).logFile).toBeUndefined();
    expect(loadConfig({ LOG_FILE: "NONE" }).logFile).toBeUndefined();
    expect(loadConfig({ LOG_FILE: "logs/flaresolverr.log" }).logFile).toBe(resolve("logs/flaresolverr.log"));
    expect(loadConfig({ LOG_FILE: "/config/flaresolverr.log" }).logFile).toBe("/config/flaresolverr.log");
  });

  test("settings that cannot apply here are noted, not fatal", () => {
    expect(loadConfig({ BROWSER_WAIT_TIMEOUT: "5" }).warnings).toEqual([]);
    expect(loadConfig({ BROWSER_WAIT_TIMEOUT: "5" }).browserWaitTimeoutMs).toBe(5000);
    expect(loadConfig({ HEADLESS: "false" }).warnings).toEqual([expect.stringContaining("HEADLESS has no effect")]);
    expect(loadConfig({ HEADLESS: "true" }).warnings).toEqual([]);
  });
});

describe("logging", () => {
  const sinks = () => {
    const lines: string[] = [];
    const push = (...args: unknown[]) => { lines.push(args.join(" ")); };
    return { lines, sinks: { log: push, warn: push, error: push } };
  };
  const at = new Date(2026, 0, 2, 3, 4, 5);

  test("file lines use upstream's format", () => {
    expect(formatLine(20, ["hello", { a: 1 }], at)).toBe("2026-01-02 03:04:05 INFO     hello { a: 1 }\n");
    expect(formatLine(30, ["careful"], at)).toBe("2026-01-02 03:04:05 WARNING  careful\n");
    expect(formatLine(10, ["%s=%d", "n", 3], at)).toBe("2026-01-02 03:04:05 DEBUG    n=3\n");
  });

  test("without sinks every level goes to stdout in upstream's line format", () => {
    const write = spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const logger = createLogger("debug", undefined, () => at);
      logger.debug("d");
      logger.warn("w %d", 2);
      logger.error("e");
      expect(write.mock.calls.map(args => String(args[0]))).toEqual([
        "2026-01-02 03:04:05 DEBUG    d\n", "2026-01-02 03:04:05 WARNING  w 2\n", "2026-01-02 03:04:05 ERROR    e\n",
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test("console logging continues and the file gets the same records, appended", () => {
    const file = join(dir, "nested", "deeper", "out.log");
    const { lines, sinks: s } = sinks();
    const logger = createLogger("info", s, () => at);
    logger.openFile(file); // creates parent directories
    logger.debug("hidden");
    logger.info("first");
    logger.warn("second");
    logger.error("third");
    logger.closeFile();
    logger.closeFile(); // idempotent
    logger.info("console only");
    expect(lines).toEqual(["first", "second", "third", "console only"]);
    expect(readFileSync(file, "utf8")).toBe(
      "2026-01-02 03:04:05 INFO     first\n2026-01-02 03:04:05 WARNING  second\n2026-01-02 03:04:05 ERROR    third\n");

    const again = createLogger("debug", sinks().sinks, () => at);
    again.openFile(file);
    again.debug("fourth");
    again.closeFile();
    expect(readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(4);
  });

  test("an unopenable LOG_FILE is a readable error", () => {
    const logger = createLogger("info", sinks().sinks);
    const target = join(dir, "is-a-directory");
    mkdirSync(target, { recursive: true });
    expect(() => logger.openFile(target)).toThrow(`LOG_FILE ${target} cannot be opened for appending`);
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    expect(() => logger.openFile(join(blocker, "x.log"))).toThrow(`LOG_FILE ${join(blocker, "x.log")} cannot be opened`);
    expect(logger.file).toBeUndefined();
  });

  test.skipIf(!existsSync("/dev/full"))("a failing write is reported once and logging continues on the console", () => {
    const { lines, sinks: s } = sinks();
    const logger = createLogger("info", s);
    logger.openFile("/dev/full");
    logger.info("one");
    logger.info("two");
    expect(lines[0]).toBe("one");
    expect(lines[1]).toContain("Writing LOG_FILE /dev/full failed");
    expect(lines[2]).toBe("two");
    expect(lines).toHaveLength(3);
    expect(logger.file).toBeUndefined();
  });
});

/** A fake isolated context that records cleanup, and a visit whose outcome the test decides. */
function fake(outcome: (url: string, signal: AbortSignal) => Promise<{ url: string; status: number }>) {
  const state = { closed: 0, visits: [] as string[] };
  const context = { async close() { state.closed++; } } as any;
  const visit = (_context: unknown, url: string, signal: AbortSignal) => {
    state.visits.push(url);
    return outcome(url, signal);
  };
  return { state, context, visit, openContext: async () => context };
}
const ok = (status: number) => async (url: string) => ({ url, status });
const hang = () => new Promise<never>(() => {});

describe("TEST_URL self-test", () => {
  test("one ordinary visit in a context that is then closed", async () => {
    const f = fake(ok(200));
    let proxyUsed: unknown = "unset";
    const result = await selfTest("http://example.test/", {
      proxy: { server: "http://proxy.test:3128" },
      openContext: async (_signal, proxy) => { proxyUsed = proxy; return f.context; },
      visit: f.visit,
    });
    expect(result).toMatchObject({ ok: true, url: "http://example.test/", status: 200 });
    expect(f.state.visits).toEqual(["http://example.test/"]);
    expect(f.state.closed).toBeGreaterThanOrEqual(1);
    expect(proxyUsed).toEqual({ server: "http://proxy.test:3128" });
  });

  test("a navigation error fails with its first line, URLs redacted", async () => {
    const f = fake(async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED at http://u:p@x.test/a?token=s\nCall log: ..."); });
    const result = await selfTest("http://u:p@x.test/a?token=s", f);
    expect(result).toMatchObject({ ok: false, error: "net::ERR_NAME_NOT_RESOLVED at http://***@x.test/a?***" });
    expect(f.state.closed).toBeGreaterThanOrEqual(1);
  });

  test("an unreachable Chrome fails", async () => {
    expect(await selfTest("http://x/", { openContext: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:9222"); } }))
      .toMatchObject({ ok: false, error: "connect ECONNREFUSED 127.0.0.1:9222" });
  });

  test("the fixed deadline covers a hung navigation and still closes the context", async () => {
    const f = fake(hang);
    const result = await selfTest("http://slow.test/", { timeoutMs: 50, ...f });
    expect(result).toMatchObject({ ok: false, error: "Timeout after 50 ms." });
    expect(result.ms).toBeLessThan(2000);
    expect(f.state.closed).toBeGreaterThanOrEqual(1);
  });

  test("a context that arrives after the deadline is closed and never used", async () => {
    const f = fake(ok(200));
    const late = Promise.withResolvers<any>();
    const result = await selfTest("http://x/", { timeoutMs: 20, openContext: () => late.promise, visit: f.visit });
    expect(result.ok).toBe(false);
    late.resolve(f.context);
    await Bun.sleep(10);
    expect(f.state.closed).toBe(1);
    expect(f.state.visits).toEqual([]);
  });

  test("a stalled CDP context close cannot hold startup past its deadline", async () => {
    let closes = 0;
    const result = await selfTest("http://x/", {
      timeoutMs: 25,
      visit: fake(ok(200)).visit,
      openContext: async () => ({ close: () => { closes++; return hang(); } }),
    });
    expect(result).toMatchObject({ ok: false, error: "Timeout after 25 ms." });
    expect(closes).toBe(1);
  });

  test("shutdown during the test aborts it", async () => {
    const f = fake(hang);
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("Shutting down.")), 20);
    const result = await selfTest("http://x/", { timeoutMs: 10000, signal: stop.signal, ...f });
    expect(result).toMatchObject({ ok: false, error: "Shutting down." });
    expect(f.state.closed).toBeGreaterThanOrEqual(1);
  });

  test("startup verdict: errors fail, HTTP error statuses only warn", async () => {
    expect(await runStartupSelfTest("http://x/", fake(async () => { throw new Error("net::ERR_CONNECTION_REFUSED"); }))).toBe(false);
    expect(await runStartupSelfTest("http://x/", fake(ok(403)))).toBe(true);
  });

  test("without TEST_URL Chrome is only probed, never fatal", async () => {
    expect(await probeChrome(async () => { throw new Error("ECONNREFUSED"); })).toBe(false);
    expect(await probeChrome(async () => ({ userAgent: "UA", product: "Chrome/1.0" }))).toBe(true);
  });

  test("a headless Chrome user agent is called out at startup", async () => {
    const warn = spyOn(log, "warn");
    try {
      expect(await probeChrome(async () => ({
        userAgent: "Mozilla/5.0 HeadlessChrome/156.0.0.0", product: "Chrome/1.0",
      }))).toBe(true);
      expect(warn.mock.calls.map(args => String(args[0])).join("\n")).toContain("running headless");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("redaction", () => {
  test("URLs lose credentials, query and fragment", () => {
    expect(redactUrl("https://user:pw@host.test:8443/p/a?x=1#f")).toBe("https://***@host.test:8443/p/a?***");
    expect(redactUrl("https://www.google.com/")).toBe("https://www.google.com/");
    expect(redactUrl("ws://127.0.0.1:9222/devtools/browser/abc?token=t")).toBe("ws://127.0.0.1:9222/devtools/browser/abc?***");
    expect(redactUrl("not a url")).toBe("<invalid URL>");
    expect(redactText("failed at 'http://a:b@h/x?s=1' and ws://h:1/?k=v."))
      .toBe("failed at 'http://***@h/x?***' and ws://h:1/?***");
  });
});

describe("process boot and shutdown", () => {
  // Chrome is pointed at a closed loopback port, so nothing leaves this machine.
  const baseEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    HOST: "127.0.0.1",
    PORT: "0",
    CHROME_ENDPOINT: "http://127.0.0.1:9",
  };
  const spawn = (env: Record<string, string>) => Bun.spawn([process.execPath, "run", "src/server.ts"], {
    cwd: resolve(import.meta.dir, ".."),
    env: { ...baseEnv, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = async (proc: ReturnType<typeof spawn>) =>
    (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());

  test("normal boot serves, logs to LOG_FILE and stops cleanly on SIGTERM", async () => {
    const file = join(dir, "boot", "service.log");
    const proc = spawn({ LOG_FILE: file });
    const reader = proc.stdout.getReader();
    let seen = "";
    const deadline = Date.now() + 10000;
    while (!/Listening on (http:\/\/\S+)/.test(seen) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
    }
    const base = /Listening on (http:\/\/\S+)/.exec(seen)?.[1];
    expect(base).toBeDefined();
    expect((await fetch(`${base}/health`)).status).toBe(200);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    const logged = readFileSync(file, "utf8");
    expect(logged).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d INFO {5}karakeep-flaresolverr /m);
    expect(logged).toContain(`Logging to LOG_FILE ${file}`);
    expect(logged).toContain("Listening on http://127.0.0.1:");
    expect(logged).toContain("Shutting down");
  }, 20000);

  test("a failing TEST_URL self-test exits 1 before listening", async () => {
    const file = join(dir, "selftest.log");
    const proc = spawn({ TEST_URL: "http://127.0.0.1:9/", LOG_FILE: file });
    const [code, text] = await Promise.all([proc.exited, output(proc)]);
    expect(code).toBe(1);
    expect(text).toContain("Startup self-test failed: could not load TEST_URL http://127.0.0.1:9/");
    expect(text).toContain("TEST_URL self-test failed; not starting.");
    expect(text).not.toContain("Listening on");
    const logged = readFileSync(file, "utf8");
    expect(logged).toContain("ERROR    Startup self-test failed");
    expect(logged).toContain("ERROR    TEST_URL self-test failed; not starting.");
  }, 20000);

  test("an unopenable LOG_FILE exits 1 with the path and reason", async () => {
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "");
    const proc = spawn({ LOG_FILE: join(blocker, "x.log") });
    const [code, text] = await Promise.all([proc.exited, output(proc)]);
    expect(code).toBe(1);
    expect(text).toContain(`Startup failed: LOG_FILE ${join(blocker, "x.log")} cannot be opened for appending`);
  }, 20000);
});

/**
 * Real proof against a private, throwaway headless Chrome (never Karakeep's): opt in with
 * SELFTEST_CHROME=/path/to/chrome (extra flags for that throwaway Chrome, e.g. --no-sandbox where user
 * namespaces are unavailable, in SELFTEST_CHROME_ARGS). Only loopback fixtures are visited.
 */
describe.skipIf(!process.env.SELFTEST_CHROME)("TEST_URL self-test against a real Chrome", () => {
  let chrome: Bun.Subprocess<"ignore", "ignore", "pipe">;
  let endpoint: string;
  let fixture: ReturnType<typeof Bun.serve>;
  const hits: string[] = [];
  const profile = join(dir, "chrome-profile");

  const pages = async () =>
    ((await (await fetch(`${endpoint}/json/list`)).json()) as Array<{ id: string; type: string }>)
      .filter(t => t.type === "page").map(t => t.id).sort();
  const run = (env: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, "run", "src/server.ts"], {
      cwd: resolve(import.meta.dir, ".."),
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", HOST: "127.0.0.1", PORT: "0", CHROME_ENDPOINT: endpoint, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc;
  };
  const readUntil = async (proc: ReturnType<typeof run>, pattern: RegExp, ms = 20000) => {
    const reader = proc.stdout.getReader();
    let seen = "";
    const deadline = Date.now() + ms;
    while (!pattern.test(seen) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    return seen;
  };

  beforeAll(async () => {
    fixture = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: req => {
        const url = new URL(req.url);
        if (url.pathname !== "/favicon.ico") hits.push(`${req.method} ${url.pathname}${url.search}`);
        return new Response("<!doctype html><title>ok</title>ok", { headers: { "content-type": "text/html" } });
      },
    });
    chrome = Bun.spawn([process.env.SELFTEST_CHROME!, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
      "--no-first-run", "--no-default-browser-check", ...(process.env.SELFTEST_CHROME_ARGS?.split(/\s+/).filter(Boolean) ?? []),
      "about:blank"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const reader = chrome.stderr.getReader();
    let err = "";
    while (!/DevTools listening on ws:\/\/[^:]+:(\d+)\//.test(err)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`Chrome exited: ${err}`);
      err += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    endpoint = `http://127.0.0.1:${/DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(err)![1]}`;
  }, 30000);

  afterAll(async () => {
    chrome?.kill();
    await chrome?.exited;
    fixture?.stop(true);
  });

  test("passes with one ordinary GET, redacts the query, cleans up and serves", async () => {
    const before = await pages();
    hits.length = 0;
    const proc = run({ TEST_URL: `http://127.0.0.1:${fixture.port}/ok?token=secret` });
    const out = await readUntil(proc, /Listening on (http:\/\/\S+)/);
    expect(out).toContain(`Test successful! HTTP 200 from http://127.0.0.1:${fixture.port}/ok?*** in`);
    expect(out).not.toContain("secret");
    expect(out).toContain("Listening on");
    expect(hits).toEqual(["GET /ok?token=secret"]);
    expect(await pages()).toEqual(before); // the self-test's context and page are gone
    const base = /Listening on (http:\/\/\S+)/.exec(out)![1];
    expect((await fetch(`${base}/health`)).status).toBe(200);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    expect(await pages()).toEqual(before);
  }, 30000);

  test("fails startup with Chrome's error when the page cannot load", async () => {
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = closed.port;
    closed.stop(true);
    const proc = run({ TEST_URL: `http://127.0.0.1:${port}/` });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(out + err).toContain(`Startup self-test failed: could not load TEST_URL http://127.0.0.1:${port}/: `);
    expect(out + err).toContain("ERR_CONNECTION_REFUSED");
    expect(out + err).not.toContain("Listening on");
  }, 30000);
});
