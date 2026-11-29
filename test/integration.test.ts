/**
 * Live tests against the real Chrome at CHROME_ENDPOINT. Opt in with INTEGRATION=1.
 * FIXTURE_HOST must be an address of this machine that Chrome can reach (e.g. this host's LAN IP);
 * a temporary fixture HTTP server binds there on a random port for the duration of the test.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server as NetServer } from "node:net";
import { compatVersion, config } from "../src/config";

const enabled = process.env.INTEGRATION === "1" && !!process.env.FIXTURE_HOST;
const fixtureHost = process.env.FIXTURE_HOST ?? "127.0.0.1";

/**
 * A minimal forward-proxy fixture for plain-http absolute-form requests. It never contacts the target:
 * it answers itself, so a page that loads proves Chrome routed the request through this proxy.
 */
function proxyFixture(name: string, credentials?: string) {
  const seen: Array<{ target: string; auth: string | null }> = [];
  const server: NetServer = createServer(socket => {
    let head = "";
    socket.on("data", chunk => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      const [requestLine, ...lines] = head.split("\r\n");
      const target = requestLine.split(" ")[1] ?? "";
      const auth = lines.find(l => l.toLowerCase().startsWith("proxy-authorization:"))?.slice(20).trim() ?? null;
      seen.push({ target, auth });
      const ok = !credentials || auth === `Basic ${btoa(credentials)}`;
      const body = ok ? `<!doctype html><title>p</title><p id="via">${name} ${requestLine}</p>` : "auth required";
      socket.end([
        ok ? "HTTP/1.1 200 OK" : "HTTP/1.1 407 Proxy Authentication Required",
        "Content-Type: text/html",
        ...(ok ? [] : ['Proxy-Authenticate: Basic realm="fixture"']),
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Connection: close", "", body,
      ].join("\r\n"));
    });
    socket.on("error", () => {});
  });
  return {
    seen,
    listen: () => new Promise<string>(resolve => server.listen(0, fixtureHost, () => {
      resolve(`http://${fixtureHost}:${(server.address() as { port: number }).port}`);
    })),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

type Target = { id: string; type: string; url: string };
async function pageTargets() {
  const list = (await (await fetch(`${config.chromeEndpoint}/json/list`)).json()) as Target[];
  return list.filter(t => t.type === "page");
}

describe.skipIf(!enabled)("integration", () => {
  let fixture: ReturnType<typeof Bun.serve>;
  let base: string;
  let handle: (req: Request) => Promise<Response>;
  let disconnect: () => Promise<void>;
  let before: Target[];
  let navigationStarted: (() => void) | undefined;
  const plainProxy = proxyFixture("plain");
  const authProxy = proxyFixture("auth", "fixture-user:fixture-pass");
  let plainUrl: string;
  let authUrl: string;

  const v1 = async (body: unknown) => {
    const res = await handle(new Request("http://local/v1", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    return { http: res.status, body: (await res.json()) as any };
  };

  beforeAll(async () => {
    fixture = Bun.serve({
      hostname: fixtureHost,
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const html = (body: string, init: ResponseInit = {}) =>
          new Response(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`,
            { ...init, headers: { "content-type": "text/html", ...(init.headers as object) } });
        switch (url.pathname) {
          case "/page":
            return html(`<p id="cookie">${req.headers.get("cookie") ?? ""}</p>`, { headers: { "set-cookie": "server=1; Path=/", "x-fixture": "yes" } });
          case "/redirect":
            return new Response(null, { status: 302, headers: { location: "/page" } });
          case "/post":
            return html(`<pre>${req.method} ${await req.text()}</pre><p id="origin">origin=${req.headers.get("origin")}</p>`);
          case "/history-start":
            return html('<script>setTimeout(() => location.href = "/history-next", 50)</script>');
          case "/history-next":
            return html('<script>history.replaceState({}, "", "/history-start")</script>second document', {
              headers: { "x-document": "second" },
            });
          case "/to-204":
            return html(`<script>setTimeout(() => { location.href = "/no-content"; }, 50)</script>`, { headers: { "x-doc": "to-204" } });
          case "/no-content":
            return new Response(null, { status: 204 });
          case "/persistent":
            return html("p", { headers: { "set-cookie": "kept=1; Path=/; Max-Age=3600" } });
          case "/media":
            return html(`<img src="/hang.png"><link rel="stylesheet" href="/hang.css">media`);
          case "/hang.png":
          case "/hang.css":
            await Bun.sleep(8000);
            return new Response("", { status: 404 });
          case "/blocked":
            return html("<h1>Just a moment...</h1>", { status: 403 });
          case "/rate-limited":
            return html("slow down", { status: 429, headers: { "retry-after": "60" } });
          case "/cf-challenge":
            // Cloudflare's documented challenge signal; also checked for POST.
            return html("<h1>Just a moment...</h1>", { status: 403, headers: { "cf-mitigated": "challenge", "set-cookie": "cf=1; Path=/" } });
          case "/cf-other":
            return html("other mitigation", { status: 403, headers: { "cf-mitigated": "block" } });
          case "/to-cf-challenge":
            return new Response(null, { status: 302, headers: { location: "/cf-challenge" } });
          case "/refresh":
            return html(`<meta http-equiv="refresh" content="0;url=/page">refreshing`);
          case "/popup":
            return html('<script>window.open("/child")</script>');
          case "/slow":
            navigationStarted?.();
            await Bun.sleep(8000);
            return html("slow");
        }
        return new Response("nope", { status: 404 });
      },
    });
    base = `http://${fixtureHost}:${fixture.port}`;
    plainUrl = await plainProxy.listen();
    authUrl = await authProxy.listen();
    before = await pageTargets();
    ({ handle } = await import("../src/server"));
    ({ disconnect } = await import("../src/browser"));
  });

  afterAll(async () => {
    await v1({ cmd: "sessions.destroy", session: "itest" }).catch(() => {});
    await disconnect?.();
    fixture?.stop(true);
    await plainProxy.close();
    await authProxy.close();
  });

  test("GET / and /health", async () => {
    const root = (await (await handle(new Request("http://local/"))).json()) as any;
    expect(root.msg).toBe("FlareSolverr is ready!");
    expect(root.userAgent).toContain("Chrome/");
    const health = await handle(new Request("http://local/health"));
    expect(health.status).toBe(200);
  });

  test("request.get follows redirects and returns FlareSolverr shape", async () => {
    const { http, body } = await v1({ cmd: "request.get", url: `${base}/redirect`, cookies: [{ name: "sent", value: "abc" }] });
    expect(http).toBe(200);
    expect(body.status).toBe("ok");
    expect(typeof body.startTimestamp).toBe("number");
    const s = body.solution;
    expect(s.url).toBe(`${base}/page`);
    expect(s.status).toBe(200);
    expect(s.headers["x-fixture"]).toBe("yes");
    expect(s.response).toContain("sent=abc");
    expect(s.cookies.map((c: any) => c.name).sort()).toEqual(["sent", "server"]);
    expect(s.userAgent).toContain("Chrome/");
  });

  test("request.post submits urlencoded form", async () => {
    const { body } = await v1({ cmd: "request.post", url: `${base}/post`, postData: "?append=1&b=two+words" });
    expect(body.solution.response).toContain("POST append=1&amp;b=two+words");
  });

  test("challenge-looking pages are reported as received", async () => {
    const { body } = await v1({ cmd: "request.get", url: `${base}/blocked` });
    expect(body.status).toBe("ok");
    expect(body.solution.status).toBe(403);
    expect(body.solution.response).toContain("Just a moment...");
  });

  const verification = "Error: Site requires verification (Cloudflare challenge, cf-mitigated: challenge); this service does not solve challenges.";
  const expectVerificationError = ({ http, body }: { http: number; body: any }) => {
    expect(http).toBe(500);
    expect(body.status).toBe("error");
    expect(body.message).toBe(verification);
    expect(body.solution).toBeUndefined();
    expect(body.version).toBe(compatVersion);
  };

  test("cf-mitigated: challenge on the committed document is a verification error", async () => {
    expectVerificationError(await v1({ cmd: "request.get", url: `${base}/cf-challenge` }));
    expectVerificationError(await v1({ cmd: "request.get", url: `${base}/to-cf-challenge` }));
    expectVerificationError(await v1({ cmd: "request.get", url: `${base}/cf-challenge`, returnOnlyCookies: true }));
    expectVerificationError(await v1({ cmd: "request.post", url: `${base}/cf-challenge`, postData: "a=1" }));
    expectVerificationError(await v1({ cmd: "request.post", url: `${base}/cf-challenge`, postData: "a=1", returnOnlyCookies: true }));
    const session = crypto.randomUUID();
    try {
      expectVerificationError(await v1({ cmd: "request.get", session, url: `${base}/cf-challenge` }));
      // The session stays usable for ordinary pages afterwards.
      expect((await v1({ cmd: "request.get", session, url: `${base}/page` })).body.status).toBe("ok");
    } finally {
      await v1({ cmd: "sessions.destroy", session });
    }
  });

  test("ordinary 403/429 and other cf-mitigated values are still returned as received", async () => {
    for (const [path, status] of [["/blocked", 403], ["/rate-limited", 429], ["/cf-other", 403]] as const) {
      const { http, body } = await v1({ cmd: "request.get", url: `${base}${path}` });
      expect(http).toBe(200);
      expect(body.status).toBe("ok");
      expect(body.solution.status).toBe(status);
    }
    const { body } = await v1({ cmd: "request.get", url: `${base}/rate-limited`, returnOnlyCookies: true });
    expect(body.status).toBe("ok");
    expect(body.solution.status).toBe(429);
  });

  test("waitInSeconds reports the page after its own navigation", async () => {
    const { body } = await v1({ cmd: "request.get", url: `${base}/refresh`, waitInSeconds: 1 });
    expect(body.solution.url).toBe(`${base}/page`);
  });

  test("history updates keep the latest committed document's response", async () => {
    const { body } = await v1({ cmd: "request.get", url: `${base}/history-start`, waitInSeconds: 0.5 });
    expect(body.solution.url).toBe(`${base}/history-start`);
    expect(body.solution.response).toContain("second document");
    expect(body.solution.headers["x-document"]).toBe("second");
  });

  test("returnOnlyCookies and screenshot", async () => {
    const { body } = await v1({ cmd: "request.get", url: `${base}/page`, returnOnlyCookies: true, returnScreenshot: true, disableMedia: true, waitInSeconds: 120, maxTimeout: 5000 });
    expect(body.solution.response).toBeUndefined();
    expect(body.solution.cookies.length).toBe(1);
    expect(Buffer.from(body.solution.screenshot, "base64").subarray(1, 4).toString()).toBe("PNG");
  });

  test("total deadline", async () => {
    const started = Date.now();
    const { http, body } = await v1({ cmd: "request.get", url: `${base}/slow`, maxTimeout: 2000 });
    expect(http).toBe(500);
    expect(body.message).toBe("Error: Timeout after 2.0 seconds.");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("a disconnected HTTP client releases its session for the next request", async () => {
    const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
    const session = crypto.randomUUID();
    const cancel = new AbortController();
    const started = Promise.withResolvers<void>();
    navigationStarted = started.resolve;
    try {
      const request = fetch(new URL("/v1", api.url), {
        method: "POST", signal: cancel.signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd: "request.get", session, url: `${base}/slow` }),
      });
      await started.promise;
      cancel.abort();
      await expect(request).rejects.toThrow();
      const next = await v1({ cmd: "request.get", session, url: `${base}/page`, maxTimeout: 3000 });
      expect(next.body.status).toBe("ok");
    } finally {
      navigationStarted = undefined;
      cancel.abort();
      await api.stop(true);
      await v1({ cmd: "sessions.destroy", session });
    }
  });

  test("sessions keep cookies; temporary contexts do not", async () => {
    expect((await v1({ cmd: "sessions.create", session: "itest" })).body.message).toBe("Session created successfully.");
    expect((await v1({ cmd: "sessions.create", session: "itest" })).body.message).toBe("Session already exists.");
    expect((await v1({ cmd: "sessions.list" })).body.sessions).toContain("itest");
    await v1({ cmd: "request.get", url: `${base}/page`, session: "itest" });
    const again = await v1({ cmd: "request.get", url: `${base}/page`, session: "itest" });
    expect(again.body.solution.response).toContain("server=1");
    const fresh = await v1({ cmd: "request.get", url: `${base}/page` });
    expect(fresh.body.solution.response).not.toContain("server=1");
    expect((await v1({ cmd: "sessions.destroy", session: "itest" })).body.message).toBe("The session has been removed.");
    const gone = await v1({ cmd: "sessions.destroy", session: "itest" });
    expect(gone.http).toBe(500);
    expect(gone.body.message).toBe("Error: The session doesn't exist.");
    expect((await v1({ cmd: "sessions.list" })).body.sessions).not.toContain("itest");
  });

  test("concurrent session creation respects the configured limit", async () => {
    const ids = Array.from({ length: config.maxSessions + 2 }, (_, i) => `limit-${i}`);
    try {
      const results = await Promise.all(ids.map(session => v1({ cmd: "sessions.create", session })));
      expect(results.filter(r => r.http === 200)).toHaveLength(config.maxSessions);
      expect(results.filter(r => r.body.message.includes("Session limit"))).toHaveLength(2);
    } finally {
      await Promise.all(ids.map(session => v1({ cmd: "sessions.destroy", session })));
    }
  });

  test("TTL replacement reserves the old session's capacity until Chrome closes it", async () => {
    const { sessionContext } = await import("../src/browser");
    const signal = AbortSignal.timeout(5000);
    const previousLimit = config.maxSessions;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    config.maxSessions = 1;
    try {
      const first = await sessionContext("original", 0, signal);
      const close = first.close.bind(first);
      first.close = async () => {
        entered.resolve();
        await resume.promise;
        return close();
      };
      await Bun.sleep(2);
      const replacement = sessionContext("original", 0.000001, signal);
      await entered.promise;
      const second = await v1({ cmd: "sessions.create", session: "other" });
      resume.resolve();
      expect(await replacement).not.toBe(first);
      expect(second.body.message).toContain("Session limit");
      expect((await v1({ cmd: "sessions.list" })).body.sessions).toEqual(["original"]);
    } finally {
      resume.resolve();
      config.maxSessions = previousLimit;
      await v1({ cmd: "sessions.destroy", session: "original" });
      await v1({ cmd: "sessions.destroy", session: "other" });
    }
  });

  test("a failed TTL replacement preserves the original session", async () => {
    const { sessionContext } = await import("../src/browser");
    const id = "failed-rotation";
    const signal = AbortSignal.timeout(5000);
    const original = await sessionContext(id, 0, signal);
    const browser = original.browser()!;
    const create = browser.newContext;
    try {
      await Bun.sleep(2);
      browser.newContext = async () => { throw new Error("context temporarily unavailable"); };
      await expect(sessionContext(id, 0.000001, signal)).rejects.toThrow("temporarily unavailable");
      expect(await sessionContext(id, 0, signal)).toBe(original);
      expect(original.isClosed()).toBe(false);
    } finally {
      browser.newContext = create;
      await v1({ cmd: "sessions.destroy", session: id });
    }
  });

  test("destroy waits for a pending create and render", async () => {
    const session = "ordered";
    const results = await Promise.all([
      v1({ cmd: "sessions.create", session }),
      v1({ cmd: "request.get", session, url: `${base}/page` }),
      v1({ cmd: "sessions.destroy", session }),
    ]);
    expect(results.map(r => r.body.status)).toEqual(["ok", "ok", "ok"]);
    expect((await v1({ cmd: "sessions.list" })).body.sessions).not.toContain(session);
  });

  test("named sessions close auxiliary tabs and rotate expired cookies", async () => {
    const session = "popup";
    try {
      await v1({ cmd: "request.get", session, url: `${base}/page` });
      const { body } = await v1({
        cmd: "request.get", session, url: `${base}/popup`, waitInSeconds: 0.3, session_ttl_minutes: 0.000001,
      });
      expect(body.solution.cookies).toHaveLength(0);
      expect((await pageTargets()).some(t => t.url === `${base}/child`)).toBe(false);
    } finally {
      await v1({ cmd: "sessions.destroy", session });
    }
  });

  test("validation errors are HTTP 500 envelopes, as upstream", async () => {
    const { http, body } = await v1({ cmd: "request.get", url: "file:///etc/passwd" });
    expect(http).toBe(500);
    expect(body.status).toBe("error");
    expect(body.version).toBe(compatVersion);
  });

  test("GET / reports the compatibility target and the adapter version separately", async () => {
    const root = (await (await handle(new Request("http://local/"))).json()) as any;
    expect(root.version).toBe(compatVersion);
    expect(root.adapter.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(root.adapter.version).not.toBe(compatVersion);
    expect((await handle(new Request("http://local/ready"))).status).toBe(200);
  });

  test("status and headers describe the committed document, not a later 204", async () => {
    const { body } = await v1({ cmd: "request.get", url: `${base}/to-204`, waitInSeconds: 0.5 });
    expect(body.solution.url).toBe(`${base}/to-204`);
    expect(body.solution.status).toBe(200);
    expect(body.solution.headers["x-doc"]).toBe("to-204");
    expect(body.solution.turnstile_token).toBeNull();
  });

  test("cookies: host-only root default, explicit path, Selenium expiry in and out", async () => {
    const { body } = await v1({
      cmd: "request.get", url: `${base}/page`,
      cookies: [
        { name: "root", value: "1" },
        { name: "exact", value: "1", path: "/page" },
        { name: "elsewhere", value: "2", path: "/other" },
        { name: "sel", value: "3", expiry: Math.floor(Date.now() / 1000) + 600, httpOnly: true },
      ],
    });
    const s = body.solution;
    expect(s.response).toContain("root=1");
    expect(s.response).toContain("exact=1");
    expect(s.response).toContain("sel=3");
    expect(s.response).not.toContain("elsewhere=2");
    const root = s.cookies.find((c: any) => c.name === "root");
    expect(root).toMatchObject({ domain: fixtureHost, path: "/", session: true, expires: -1 });
    expect(root.expiry).toBeUndefined();
    const sel = s.cookies.find((c: any) => c.name === "sel");
    expect(sel).toMatchObject({ httpOnly: true, session: false });
    expect(Number.isInteger(sel.expiry)).toBe(true);
    const persisted = await v1({ cmd: "request.get", url: `${base}/persistent`, returnOnlyCookies: true });
    expect(persisted.body.solution.cookies[0]).toMatchObject({ name: "kept", session: false });
    expect(persisted.body.solution.cookies[0].expiry).toBeGreaterThan(Date.now() / 1000);
  });

  test("POST is an ordinary form submission from an opaque origin", async () => {
    const { body } = await v1({ cmd: "request.post", url: `${base}/post`, postData: "submit=go&a=1" });
    expect(body.solution.response).toContain("POST submit=go&amp;a=1");
    expect(body.solution.response).toContain("origin=null");
  });

  test("disableMedia blocks media and survives a deadline with routes pending", async () => {
    const ok = await v1({ cmd: "request.get", url: `${base}/media`, disableMedia: true, maxTimeout: 5000 });
    expect(ok.body.status).toBe("ok");
    expect(ok.body.solution.response).toContain("media");
    const late = await v1({ cmd: "request.get", url: `${base}/slow`, disableMedia: true, maxTimeout: 1500 });
    expect(late.body.message).toBe("Error: Timeout after 1.5 seconds.");
    await Bun.sleep(300); // Let any late route callback settle; an unhandled rejection would fail the run.
  });

  test("a maxTimeout beyond the server's idle timeout keeps the HTTP connection open", async () => {
    const api = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 2, fetch: handle });
    try {
      const res = await fetch(new URL("/v1", api.url), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd: "request.get", url: `${base}/slow`, maxTimeout: 15000 }),
      });
      expect(((await res.json()) as any).solution.response).toContain("slow");
    } finally {
      await api.stop(true);
    }
  }, 20000);

  describe("proxy", () => {
    const via = (body: any) => /<p id="via">([^<]*)<\/p>/.exec(body.solution?.response ?? "")?.[1];

    test("per-request proxy, and Prowlarr's all-null proxy means direct", async () => {
      const proxied = await v1({ cmd: "request.get", url: "http://via-proxy.test/a", proxy: { url: plainUrl } });
      expect(proxied.body.status).toBe("ok");
      expect(via(proxied.body)).toBe("plain GET http://via-proxy.test/a HTTP/1.1");
      const direct = await v1({ cmd: "request.get", url: `${base}/page`, proxy: { url: null, username: null, password: null } });
      expect(direct.body.solution.headers["x-fixture"]).toBe("yes");
    });

    test("proxy credentials are answered on 407", async () => {
      const { body } = await v1({
        cmd: "request.get", url: "http://via-proxy.test/auth",
        proxy: { url: authUrl, username: "fixture-user", password: "fixture-pass" },
      });
      expect(via(body)).toBe("auth GET http://via-proxy.test/auth HTTP/1.1");
      expect(authProxy.seen.some(r => r.target === "http://via-proxy.test/auth" && r.auth === `Basic ${btoa("fixture-user:fixture-pass")}`)).toBe(true);
    });

    test("an unreachable proxy is an error, not a silent direct fetch", async () => {
      const { http, body } = await v1({ cmd: "request.get", url: "http://via-proxy.test/unreachable", proxy: { url: "http://127.0.0.1:9" }, maxTimeout: 10000 });
      expect(http).toBe(500);
      expect(body.message).toContain("ERR_PROXY_CONNECTION_FAILED");
    });

    test("a session keeps its creation proxy; request proxies do not override it", async () => {
      const session = "proxy-session";
      try {
        await v1({ cmd: "sessions.create", session, proxy: { url: plainUrl } });
        const { body } = await v1({
          cmd: "request.get", session, url: "http://via-proxy.test/s",
          proxy: { url: authUrl, username: "fixture-user", password: "fixture-pass" },
        });
        expect(via(body)).toStartWith("plain ");
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    });

    test("a session created by request.get uses its proxy, also after TTL rotation", async () => {
      const session = "proxy-auto";
      const proxy = { url: authUrl, username: "fixture-user", password: "fixture-pass" };
      try {
        expect(via((await v1({ cmd: "request.get", session, url: "http://via-proxy.test/1", proxy })).body)).toStartWith("auth ");
        await Bun.sleep(20);
        const rotated = await v1({ cmd: "request.get", session, url: "http://via-proxy.test/2", session_ttl_minutes: 0.0001 });
        expect(via(rotated.body)).toBe("auth GET http://via-proxy.test/2 HTTP/1.1");
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    });

    test("PROXY_URL is the default; an explicit request proxy wins", async () => {
      const saved = config.defaultProxy;
      config.defaultProxy = { server: plainUrl };
      const session = "proxy-env";
      try {
        expect(via((await v1({ cmd: "request.get", url: "http://via-proxy.test/env" })).body)).toStartWith("plain ");
        expect(via((await v1({ cmd: "request.get", url: "http://via-proxy.test/env", proxy: { url: null } })).body)).toStartWith("plain ");
        const explicit = await v1({
          cmd: "request.get", url: "http://via-proxy.test/env",
          proxy: { url: authUrl, username: "fixture-user", password: "fixture-pass" },
        });
        expect(via(explicit.body)).toStartWith("auth ");
        await v1({ cmd: "sessions.create", session });
        expect(via((await v1({ cmd: "request.get", session, url: "http://via-proxy.test/env-s" })).body)).toStartWith("plain ");
      } finally {
        config.defaultProxy = saved;
        await v1({ cmd: "sessions.destroy", session });
      }
    });
  });

  test("dropped CDP connection forgets sessions and reconnects", async () => {
    const { browser, sessionIds } = await import("../src/browser");
    await v1({ cmd: "sessions.create", session: "drop" });
    const old = await browser();
    await old.close(); // Simulates the transport dropping; Chrome disposes our contexts.
    await Bun.sleep(100);
    expect(sessionIds()).not.toContain("drop");
    const { body } = await v1({ cmd: "request.get", url: `${base}/page`, session: "drop" });
    expect(body.status).toBe("ok");
    expect(await browser()).not.toBe(old);
    await v1({ cmd: "sessions.destroy", session: "drop" });
  });

  test("Karakeep's existing tabs are untouched and no tabs leak", async () => {
    await Bun.sleep(500);
    const after = await pageTargets();
    expect(after.map(t => t.id).sort()).toEqual(before.map(t => t.id).sort());
  });
});
