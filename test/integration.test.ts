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
  /** Every fixture request: method, path+query, Cookie header and body. */
  const hits: Array<{ method: string; path: string; cookie: string | null; body: string }> = [];
  const hitsFor = (prefix: string) => hits.filter(h => h.path.startsWith(prefix));
  const direct = { create: () => undefined };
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
        const body = req.method === "POST" ? await req.text() : "";
        hits.push({ method: req.method, path: url.pathname + url.search, cookie: req.headers.get("cookie"), body });
        const cf = { server: "cloudflare", "cf-ray": "8f00000000000000-AMS" };
        const html = (body: string, init: ResponseInit = {}) =>
          new Response(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`,
            { ...init, headers: { "content-type": "text/html", ...(init.headers as object) } });
        switch (url.pathname) {
          case "/page":
            return html(`<p id="cookie">${req.headers.get("cookie") ?? ""}</p>`, { headers: { "set-cookie": "server=1; Path=/", "x-fixture": "yes" } });
          case "/redirect":
            return new Response(null, { status: 302, headers: { location: "/page" } });
          case "/post":
            return html(`<pre>${req.method} ${body}</pre><p id="origin">origin=${req.headers.get("origin")}</p>`);
          case "/post-redirect":
            return new Response(null, { status: 303, headers: { location: "/page" } });
          case "/storage":
            return html(`<p id="n"></p><script>sessionStorage.n = String(Number(sessionStorage.n || 0) + 1);
              document.getElementById("n").textContent = "visits=" + sessionStorage.n;</script>`);
          case "/env":
            return html(`<p id="env"></p><script>document.getElementById("env").textContent =
              [navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone].join("|");</script>`
              + `<p id="al">${req.headers.get("accept-language")}</p>`);
          case "/ua":
            return html(`<p id="ua">${req.headers.get("user-agent")}</p>`);
          case "/media-ext":
            return html('<img src="/m/a.png"><img src="/m/b.PNG"><link rel="stylesheet" href="/m/c.css"><img src="/m/d.php">media-ext');
          case "/cf-page":
            // A Cloudflare managed challenge without the cf-mitigated header (e.g. stripped by a proxy).
            return new Response(`<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body>
              <div id="challenge-error-text">Enable JavaScript and cookies to continue</div>
              <script>(function(){window._cf_chl_opt = {cvId: '3', cZone: 'example', cType: 'managed'};
              var cpo = document.createElement('script'); cpo.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f';
              document.getElementsByTagName('head')[0].appendChild(cpo);}());</script></body></html>`,
              { status: 403, headers: { "content-type": "text/html", ...cf } });
          case "/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1":
            return new Response("/* fixture */", { headers: { "content-type": "application/javascript" } });
          case "/cf-denied":
            return new Response(`<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>
              <div id="cf-wrapper"><div id="cf-error-details" class="cf-error-details-wrapper">
              <h1 data-translate="block_headline">Sorry, you have been blocked</h1></div></div></body></html>`,
              { status: 403, headers: { "content-type": "text/html", ...cf } });
          case "/cf-1020":
            return new Response(`<!DOCTYPE html><html><head><title>Access denied | ${url.host} used Cloudflare to restrict access</title></head>
              <body><div id="cf-wrapper"><div id="cf-error-details"><div class="cf-error-title"><h1>
              <span class="cf-code-label">Error <span>1020</span></span></h1></div></div></div></body></html>`,
              { status: 403, headers: { "content-type": "text/html", ...cf } });
          case "/cf-522":
            // Cloudflare's generic origin error page: branded, but neither a challenge nor a denial.
            return new Response(`<!DOCTYPE html><html><head><title>${url.host} | 522: Connection timed out</title></head>
              <body><div id="cf-wrapper"><div id="cf-error-details"><h1>Connection timed out</h1></div></div></body></html>`,
              { status: 522, headers: { "content-type": "text/html", ...cf } });
          case "/turnstile-widget":
            // An ordinary login form with an embedded Turnstile widget and Cloudflare's JSD beacon.
            return new Response(`<!DOCTYPE html><html><head><title>Just a moment...</title>
              <script src="/turnstile/v0/api.js" async></script></head><body>
              <form><div class="cf-turnstile" data-sitekey="x"></div><input name="cf-turnstile-response" type="hidden"></form>
              <script>var s = document.createElement('script'); s.src = '/cdn-cgi/challenge-platform/scripts/jsd/main.js';</script>
              Please verify you are human. Cloudflare challenge. Access denied.</body></html>`,
              { status: 403, headers: { "content-type": "text/html", ...cf } });
          case "/turnstile/v0/api.js":
            return new Response("", { headers: { "content-type": "application/javascript" } });
          case "/turnstile":
            // A Turnstile widget whose token appears after the configured number of Tab presses and Space.
            return html(`<form><input name="cf-turnstile-response" type="hidden" value=""></form>
              <p id="turnstile">tabs_till_verify fixture</p>
              <script>
                let tabs = 0;
                document.addEventListener("keydown", event => {
                  if (event.key === "Tab") tabs++;
                  if (event.code === "Space" || event.key === " ") {
                    if (tabs >= 2) document.querySelector("input[name='cf-turnstile-response']").value = "token-" + tabs;
                  }
                });
              </script>`);
          case "/turnstile-button":
            // The secondary upstream path: a visible "Verify you are human" input button.
            return html(`<form><input name="cf-turnstile-response" type="hidden" value=""></form>
              <input type="button" value="Verify you are human"
                onclick="document.querySelector('input[name=cf-turnstile-response]').value = 'token-button'">`);
          case "/turnstile-multi":
            // Two widgets on one page: the first input stays empty, the solved widget is the second.
            return html(`<form><input name="cf-turnstile-response" type="hidden" value="">
              <input id="second" name="cf-turnstile-response" type="hidden" value=""></form>
              <script>
                document.addEventListener("keydown", event => {
                  if (event.code === "Space" || event.key === " ")
                    document.getElementById("second").value = "token-second";
                });
              </script>`);
          case "/turnstile-challenge":
            // Turnstile inside a Cloudflare challenge page: its token clears the challenge markers.
            return new Response(`<!DOCTYPE html><html><head><title>Just a moment...</title>
              <script>(function(){window._cf_chl_opt = {cType: 'managed'};
              var s = document.createElement('script'); s.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f';
              document.head.appendChild(s);}());</script></head><body>
              <form><input name="cf-turnstile-response" type="hidden" value=""></form>
              <div id="challenge-error-text">Enable JavaScript and cookies to continue</div>
              <script>
                document.addEventListener("keydown", event => {
                  if (event.code !== "Space" && event.key !== " ") return;
                  const input = document.querySelector("input[name='cf-turnstile-response']");
                  if (!input.value) { input.value = "token-challenge"; return; }
                  document.title = "solved";
                  document.getElementById("challenge-error-text")?.remove();
                  document.querySelectorAll("script").forEach(s => s.remove());
                });
              </script></body></html>`,
              { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge", ...cf } });
          case "/turnstile-challenge-inline":
            // The first widget click both fills the token and clears the challenge markers in place.
            return new Response(`<!DOCTYPE html><html><head><title>Just a moment...</title>
              <script>(function(){window._cf_chl_opt = {cType: 'managed'};
              var s = document.createElement('script'); s.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f';
              document.head.appendChild(s);}());</script></head><body>
              <form><input name="cf-turnstile-response" type="hidden" value=""></form>
              <div id="challenge-error-text">Enable JavaScript and cookies to continue</div>
              <script>
                document.addEventListener("keydown", event => {
                  if (event.code !== "Space" && event.key !== " ") return;
                  document.querySelector("input[name='cf-turnstile-response']").value = "token-inline";
                  document.title = "solved";
                  document.getElementById("challenge-error-text")?.remove();
                  document.querySelectorAll("script").forEach(s => s.remove());
                });
              </script></body></html>`,
              { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge", ...cf } });
          case "/turnstile-navigate":
            // The widget submits the form as soon as verification succeeds.
            return html(`<input name="cf-turnstile-response" type="hidden" value="">
              <script>
                document.addEventListener("keydown", event => {
                  if (event.code === "Space" || event.key === " ") location.href = "/page";
                });
              </script>`);
          case "/challenge-self-clears": {
            // A challenge whose markers disappear without interaction during BROWSER_WAIT_TIMEOUT.
            return new Response(`<!DOCTYPE html><html><head><title>Just a moment...</title>
              <script>(function(){window._cf_chl_opt = {cType: 'managed'};
              var s = document.createElement('script'); s.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f';
              document.head.appendChild(s);}());</script></head><body>
              <div id="challenge-error-text">Enable JavaScript and cookies to continue</div>
              <script>
                setTimeout(() => {
                  document.title = "cleared by itself";
                  document.getElementById("challenge-error-text")?.remove();
                  document.querySelectorAll("script").forEach(s => s.remove());
                }, 250);
              </script></body></html>`,
              { status: 403, headers: { "content-type": "text/html", ...cf } });
          }
          case "/challenge-fades-during-pause":
            // Markers clear during clickVerify's five-second pause; focus stays on a control.
            return new Response(`<!DOCTYPE html><html><head><title>Just a moment...</title>
              <script>(function(){window._cf_chl_opt = {cType: 'managed'};
              var s = document.createElement('script'); s.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f';
              document.head.appendChild(s);}());</script></head><body>
              <input id="dest" autofocus>
              <script>
                document.getElementById("dest").addEventListener("keydown", () => { document.title = "pressed"; });
                setTimeout(() => {
                  document.title = "cleared";
                  document.querySelectorAll("script").forEach(s => s.remove());
                }, 2000);
              </script></body></html>`,
              { status: 403, headers: { "content-type": "text/html", ...cf } });
          case "/cf-header-only":
            // A cf-mitigated response with no challenge DOM markers (e.g. stripped by a proxy).
            return html("header-only challenge", { status: 403, headers: { ...cf, "cf-mitigated": "challenge" } });
          case "/challenge-to-header-only":
            // The challenge document navigates to a fresh markerless cf-mitigated response.
            return new Response(`<!DOCTYPE html><html><head><title>Just a moment...</title>
              <script>(function(){window._cf_chl_opt = {cType: 'managed'};
              var s = document.createElement('script'); s.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f';
              document.head.appendChild(s);
              setTimeout(() => location.href = "/cf-header-only", 250);}());</script></head><body>
              <div id="challenge-error-text">Enable JavaScript and cookies to continue</div></body></html>`,
              { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge", ...cf } });
          case "/ddos-guard":
            return new Response(`<!DOCTYPE html><html><head><title>DDoS-Guard</title></head><body>
              <script src="/.well-known/ddos-guard/check?context=free_splash"></script>Checking your browser</body></html>`,
              { status: 403, headers: { "content-type": "text/html", server: "ddos-guard" } });
          case "/ddos-guard-word":
            return html("<p>Protected by DDoS-Guard</p>", { headers: { server: "ddos-guard" } });
          case "/leave-http":
            return html('<script>setTimeout(() => location.replace("about:blank"), 50)</script>');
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
          case "/hash":
            return html(`doc ${hits.filter(h => h.path === "/hash").length}`, { headers: { "x-hash-doc": String(hits.filter(h => h.path === "/hash").length) } });
          case "/ua-override":
            return html(`<script>Object.defineProperty(Navigator.prototype, "userAgent", { get: () => "spoofed/1.0" });</script>ua`);
          case "/scoped/set":
            return new Response("<!doctype html><title>t</title>set", { headers: [["content-type", "text/html"],
              ["set-cookie", "scoped=old; Path=/scoped/"], ["set-cookie", "scoped=far; Path=/elsewhere/"], ["set-cookie", "keep=1; Path=/"]] });
          case "/scoped/page":
          case "/elsewhere/page":
            return html(`<p id="cookie">${req.headers.get("cookie") ?? ""}</p>`);
          case "/late-cookie":
            return html(`<script>setTimeout(() => { document.cookie = "late=1; path=/"; }, 300)</script>late`);
          case "/state":
            return html(`<p id="token"></p><script>window.token = Math.random().toString(36).slice(2);
              document.getElementById("token").textContent = window.token; document.cookie = "state=1; path=/";</script>`);
          case "/delayed":
            return html(`<p>before-wait</p><script>setTimeout(() => location.href = "/after", 250)</script>`);
          case "/after":
            return html("<p>after-wait</p>", { headers: { "set-cookie": "delayed=1; Path=/" } });
          case "/hop": {
            // A page that keeps replacing its document: each hop names itself in the URL, a header and the HTML.
            const n = Number(url.searchParams.get("n") ?? 0);
            const next = n < 40 ? `<script>setTimeout(() => location.replace("/hop?n=${n + 1}"), 25)</script>` : "";
            return html(`<p id="hop">hop ${n}</p>${next}`, { headers: { "x-hop": String(n) } });
          }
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

  test("one reported user agent: GET /, the request header and the solution agree; pages cannot change it", async () => {
    const { http, body } = await v1({ cmd: "request.get", url: `${base}/ua` });
    const root = (await (await handle(new Request("http://local/"))).json()) as any;
    expect(http).toBe(200);
    expect(body.solution.userAgent).toContain("Chrome/");
    expect(body.solution.userAgent).not.toContain("HeadlessChrome");
    expect(body.solution.response).toContain(`<p id="ua">${body.solution.userAgent}</p>`);
    expect(root.userAgent).toBe(body.solution.userAgent);
    const overridden = await v1({ cmd: "request.get", url: `${base}/ua-override` });
    expect(overridden.body.solution.userAgent).toBe(root.userAgent);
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

  const verification = "Error: Site requires verification (Cloudflare challenge, cf-mitigated: challenge); this adapter could not clear the challenge.";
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

  test("a new document without an HTTP response cannot inherit the old document's headers", async () => {
    const { http, body } = await v1({ cmd: "request.get", url: `${base}/leave-http`, waitInSeconds: 0.4 });
    expect(http).toBe(500);
    expect(body.solution).toBeUndefined();
    expect(body.message).toContain("no document response");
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
      const first = await sessionContext("original", 0, signal, direct);
      const close = first.close.bind(first);
      first.close = async () => {
        entered.resolve();
        await resume.promise;
        return close();
      };
      await Bun.sleep(2);
      const replacement = sessionContext("original", 0.000001, signal, direct);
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
    const original = await sessionContext(id, 0, signal, direct);
    const browser = original.browser()!;
    const create = browser.newContext;
    try {
      await Bun.sleep(2);
      browser.newContext = async () => { throw new Error("context temporarily unavailable"); };
      await expect(sessionContext(id, 0.000001, signal, direct)).rejects.toThrow("temporarily unavailable");
      expect(await sessionContext(id, 0, signal, direct)).toBe(original);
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

  describe("Turnstile CAPTCHA solving (tabs_till_verify)", () => {
    test("keyboard path returns the token from the response input", async () => {
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/turnstile`, tabs_till_verify: 2, maxTimeout: 30000,
      });
      expect(http).toBe(200);
      expect(body.status).toBe("ok");
      expect(body.solution.turnstile_token).toBe("token-2");
      expect(body.solution.response).toContain("tabs_till_verify fixture");
    }, 40000);

    test("clicks the 'Verify you are human' button when it is present", async () => {
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/turnstile-button`, tabs_till_verify: 1, maxTimeout: 30000,
      });
      expect(http).toBe(200);
      expect(body.solution.turnstile_token).toBe("token-button");
    }, 40000);

    test("without tabs_till_verify the widget is not touched and the token stays null", async () => {
      const { body } = await v1({ cmd: "request.get", url: `${base}/turnstile` });
      expect(body.solution.turnstile_token).toBeNull();
    });

    test("request.post ignores tabs_till_verify, as upstream", async () => {
      const { body } = await v1({
        cmd: "request.post", url: `${base}/turnstile`, postData: "a=1", tabs_till_verify: 2, maxTimeout: 30000,
      });
      expect(body.solution.turnstile_token).toBeNull();
    }, 40000);

    test("watching every widget returns the token of the one that was solved", async () => {
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/turnstile-multi`, tabs_till_verify: 0, maxTimeout: 30000,
      });
      expect(http).toBe(200);
      expect(body.solution.turnstile_token).toBe("token-second");
    }, 40000);

    test("a navigation triggered by the widget still captures the destination", async () => {
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/turnstile-navigate`, tabs_till_verify: 0, maxTimeout: 30000,
      });
      expect(http).toBe(200);
      expect(body.solution.url).toBe(`${base}/page`);
      expect(body.solution.turnstile_token).toBeNull();
      expect(body.solution.response).toContain('id="cookie"');
    }, 40000);

    test("a detected Cloudflare challenge is waited out and reported as solved", async () => {
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/turnstile-challenge`, tabs_till_verify: 1, maxTimeout: 45000,
      });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge solved!");
      expect(body.solution.challengeSolved).toBeUndefined();
      expect(body.solution.turnstile_token).toBe("token-challenge");
      expect(body.solution.headers["cf-mitigated"]).toBe("challenge");
      expect(body.solution.response).toContain("<title>solved</title>");
      expect(body.solution.response).not.toContain("challenge-error-text");
    }, 60000);

    test("a reload into a fresh markerless cf-mitigated response is still an error", async () => {
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/challenge-to-header-only`, tabs_till_verify: 1, maxTimeout: 30000,
      });
      expect(http).toBe(500);
      expect(body.message).toContain("Site requires verification (Cloudflare challenge, cf-mitigated: challenge)");
      expect(body.solution).toBeUndefined();
    }, 40000);

    test("a widget that clears the challenge in place still returns the token", async () => {
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/turnstile-challenge-inline`, tabs_till_verify: 1, maxTimeout: 30000,
      });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge solved!");
      expect(body.solution.turnstile_token).toBe("token-inline");
      expect(body.solution.headers["cf-mitigated"]).toBe("challenge");
      expect(body.solution.response).toContain("<title>solved</title>");
    }, 40000);

    test("a challenge that clears during the wait is not clicked", async () => {
      const started = Date.now();
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/challenge-self-clears`, tabs_till_verify: 1, maxTimeout: 30000,
      });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge solved!");
      expect(body.solution.response).toContain("cleared by itself");
      // The click path pauses 8 seconds; polling must return as soon as the markers disappear.
      expect(Date.now() - started).toBeLessThan(5000);
    }, 40000);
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

  describe("session tabs", () => {
    test("a named session keeps one tab, so sessionStorage persists; one-off requests are isolated", async () => {
      const session = `tab-${crypto.randomUUID()}`;
      const visits = (body: any) => /visits=(\d+)/.exec(body.solution?.response ?? "")?.[1];
      try {
        expect(visits((await v1({ cmd: "request.get", session, url: `${base}/storage` })).body)).toBe("1");
        await v1({ cmd: "request.get", session, url: `${base}/page` });
        expect(visits((await v1({ cmd: "request.get", session, url: `${base}/storage` })).body)).toBe("2");
        expect(visits((await v1({ cmd: "request.get", url: `${base}/storage` })).body)).toBe("1");
        expect(visits((await v1({ cmd: "request.get", url: `${base}/storage` })).body)).toBe("1");
        // A POST from the session tab starts on an opaque page, but the tab (and its storage) survives.
        expect((await v1({ cmd: "request.post", session, url: `${base}/post`, postData: "a=1" })).body.solution.response).toContain("origin=null");
        expect(visits((await v1({ cmd: "request.get", session, url: `${base}/storage` })).body)).toBe("3");
        // The tab is the session's only page, and it stays open between requests.
        expect((await pageTargets()).filter(t => t.url === `${base}/storage`)).toHaveLength(1);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
      expect((await pageTargets()).some(t => t.url === `${base}/storage`)).toBe(false);
    });

    test("a fragment-only change still loads and reports a new document", async () => {
      const session = `hash-${crypto.randomUUID()}`;
      try {
        const first = await v1({ cmd: "request.get", session, url: `${base}/hash` });
        const second = await v1({ cmd: "request.get", session, url: `${base}/hash#part` });
        expect(second.body.status).toBe("ok");
        expect(second.body.solution.url).toBe(`${base}/hash#part`);
        expect(Number(second.body.solution.headers["x-hash-doc"])).toBe(Number(first.body.solution.headers["x-hash-doc"]) + 1);
        const third = await v1({ cmd: "request.get", session, url: `${base}/hash#part` });
        expect(Number(third.body.solution.headers["x-hash-doc"])).toBe(Number(second.body.solution.headers["x-hash-doc"]) + 1);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    });

    test("an abandoned session request resets the tab; the session still works and keeps cookies", async () => {
      const session = `abort-${crypto.randomUUID()}`;
      try {
        await v1({ cmd: "request.get", session, url: `${base}/page` });
        const late = await v1({ cmd: "request.get", session, url: `${base}/slow`, maxTimeout: 1000 });
        expect(late.body.message).toBe("Error: Timeout after 1.0 seconds.");
        const next = await v1({ cmd: "request.get", session, url: `${base}/page`, maxTimeout: 5000 });
        expect(next.body.solution.response).toContain("server=1");
        // The abandoned tab was closed before the next request ran.
        expect((await pageTargets()).some(t => t.url === `${base}/slow`)).toBe(false);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    });
  });

  describe("passive verification and denial identification", () => {
    test("a Cloudflare challenge page without cf-mitigated is waited out", async () => {
      for (const session of [undefined, `cfpage-${crypto.randomUUID()}`]) {
        const { http, body } = await v1({
          cmd: "request.get", url: `${base}/cf-page`, maxTimeout: 2500, ...(session && { session }),
        });
        expect(http).toBe(500);
        expect(body.message).toBe("Error: Timeout after 2.5 seconds.");
        expect(body.solution).toBeUndefined();
        if (session) {
          // The challenge is not left running in the session tab. The response can return
          // before the aborted navigation finishes its cleanup, so give it a moment.
          await Bun.sleep(500);
          expect((await pageTargets()).some(t => t.url === `${base}/cf-page`)).toBe(false);
          expect((await v1({ cmd: "request.get", session, url: `${base}/page` })).body.status).toBe("ok");
          await v1({ cmd: "sessions.destroy", session });
        }
      }
    });

    test("Cloudflare block pages are denial errors, distinct from verification", async () => {
      for (const path of ["/cf-denied", "/cf-1020"]) {
        const { http, body } = await v1({ cmd: "request.get", url: `${base}${path}` });
        expect(http).toBe(500);
        expect(body.message).toBe("Error: Access denied by Cloudflare (Cloudflare block page, HTTP 403); this is a block, not a verification challenge.");
      }
    });

    test("a DDoS-Guard check page is waited out", async () => {
      const { body } = await v1({ cmd: "request.get", url: `${base}/ddos-guard`, maxTimeout: 2500 });
      expect(body.message).toBe("Error: Timeout after 2.5 seconds.");
    });

    test("an ordinary GET waits out a challenge without tabs_till_verify", async () => {
      const { http, body } = await v1({ cmd: "request.get", url: `${base}/challenge-self-clears`, maxTimeout: 30000 });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge solved!");
      expect(body.solution.response).toContain("cleared by itself");
    });

    test("an ordinary POST waits out a challenge without tabs_till_verify", async () => {
      const { http, body } = await v1({
        cmd: "request.post", url: `${base}/challenge-self-clears`, postData: "a=1", maxTimeout: 30000,
      });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge solved!");
    });

    test("an ordinary GET clicks through a challenge without returning a token", async () => {
      const { http, body } = await v1({ cmd: "request.get", url: `${base}/turnstile-challenge-inline`, maxTimeout: 30000 });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge solved!");
      expect(body.solution.turnstile_token).toBeNull();
    }, 40000);

    test("a challenge that clears during the click pause is not pressed", async () => {
      const { http, body } = await v1({ cmd: "request.get", url: `${base}/challenge-fades-during-pause`, maxTimeout: 30000 });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge solved!");
      expect(body.solution.response).toContain("<title>cleared</title>");
      expect(body.solution.response).not.toContain("pressed");
    }, 40000);

    test("embedded widgets, incidental words and generic errors are returned as received", async () => {
      for (const [path, status] of [["/turnstile-widget", 403], ["/cf-522", 522], ["/ddos-guard-word", 200], ["/blocked", 403]] as const) {
        const { http, body } = await v1({ cmd: "request.get", url: `${base}${path}` });
        expect(http).toBe(200);
        expect(body.status).toBe("ok");
        expect(body.message).toBe("Page rendered by Chrome.");
        expect(body.solution.status).toBe(status);
      }
    });
  });

  test("locale and time zone apply to the adapter's own contexts", async () => {
    const saved = { locale: config.locale, timezoneId: config.timezoneId };
    config.locale = "de-DE";
    config.timezoneId = "Asia/Tokyo";
    const session = `env-${crypto.randomUUID()}`;
    try {
      for (const extra of [{}, { session }]) {
        const { body } = await v1({ cmd: "request.get", url: `${base}/env`, ...extra });
        expect(body.solution.response).toContain("de-DE|Asia/Tokyo");
        expect(body.solution.response).toMatch(/<p id="al">de-DE/);
      }
    } finally {
      Object.assign(config, saved);
      await v1({ cmd: "sessions.destroy", session });
    }
  });

  describe("strict compatibility (FLARESOLVERR_STRICT_COMPAT)", () => {
    const strictly = async <T>(run: () => Promise<T>) => {
      const saved = config.strictCompat;
      config.strictCompat = true;
      try {
        return await run();
      } finally {
        config.strictCompat = saved;
      }
    };

    test("upstream envelope: message, status 200, empty headers, Selenium cookies, page source", () => strictly(async () => {
      const { http, body } = await v1({ cmd: "request.get", url: `${base}/redirect`, cookies: [{ name: "sent", value: "abc", expires: 1 }] });
      expect(http).toBe(200);
      expect(body.message).toBe("Challenge not detected!");
      const s = body.solution;
      expect(s.url).toBe(`${base}/page`);
      expect(s.status).toBe(200);
      expect(s.headers).toEqual({});
      expect(s.response).toStartWith("<!DOCTYPE html><html><head><title>t</title></head>");
      expect(s.turnstile_token).toBeNull();
      const server = s.cookies.find((c: any) => c.name === "server");
      expect(Object.keys(server)).toEqual(["domain", "httpOnly", "name", "path", "sameSite", "secure", "value"]);
      expect(server).toEqual({ domain: fixtureHost, httpOnly: false, name: "server", path: "/", sameSite: "Lax", secure: false, value: "1" });
      const sent = s.cookies.find((c: any) => c.name === "sent");
      expect(sent).toEqual({ domain: fixtureHost, httpOnly: false, name: "sent", path: "/", sameSite: "Lax", secure: false, value: "abc" }); // `expires` ignored, as ChromeDriver
      const persisted = await v1({ cmd: "request.get", url: `${base}/persistent`, returnOnlyCookies: true });
      expect(persisted.body.solution.headers).toBeUndefined();
      expect(persisted.body.solution.response).toBeUndefined();
      expect(Object.keys(persisted.body.solution.cookies[0])).toEqual(["domain", "expiry", "httpOnly", "name", "path", "sameSite", "secure", "value"]);
      expect(Number.isInteger(persisted.body.solution.cookies[0].expiry)).toBe(true);
    }));

    test("cookies are set after the first navigation (on the redirected page) and the page loads again", () => strictly(async () => {
      hits.length = 0;
      await v1({ cmd: "request.get", url: `${base}/redirect?strict-cookies`, cookies: [{ name: "late", value: "1" }] });
      expect(hits.filter(h => h.path === "/redirect?strict-cookies" || h.path === "/page").map(h => [h.path, h.cookie?.includes("late=1") ?? false]))
        .toEqual([["/redirect?strict-cookies", false], ["/page", false], ["/redirect?strict-cookies", true], ["/page", true]]);
      hits.length = 0;
      const posted = await v1({ cmd: "request.post", url: `${base}/post`, postData: "a=1", cookies: [{ name: "p", value: "2" }] });
      expect(hits.filter(h => h.path === "/post").map(h => h.cookie?.includes("p=2") ?? false)).toEqual([false, true]);
      expect(posted.body.solution.cookies.map((c: any) => c.name)).toEqual(["p"]);
      // ChromeDriver rejects a cookie for another domain.
      const foreign = await v1({ cmd: "request.get", url: `${base}/page`, cookies: [{ name: "x", value: "1", domain: "other.invalid" }] });
      expect(foreign.http).toBe(500);
      expect(foreign.body.message).toBe("Error: Error solving the challenge. Message: invalid cookie domain: Cookie 'domain' mismatch");
    }));

    test("quotes remain part of a submitted form field name", () => strictly(async () => {
      const name = 'a" title="b';
      hits.length = 0;
      const result = await v1({ cmd: "request.post", url: `${base}/post`, postData: encodeURIComponent(name) + "=value&setAttribute=ok" });
      expect(result.http).toBe(200);
      const fields = new URLSearchParams(hits.find(h => h.path === "/post")?.body);
      expect(fields.get(name)).toBe("value");
      expect(fields.get("setAttribute")).toBe("ok");
    }));

    test("request.post uses upstream's form parsing, including blank and redirected submissions", () => strictly(async () => {
      hits.length = 0;
      await v1({ cmd: "request.post", url: `${base}/post`, postData: "?a=1&b=two+words&submit=go&c=%26amp%3B&d=l1%0Al2&e&&f=%E2%82%AC" });
      await v1({ cmd: "request.post", url: `${base}/post`, postData: "" });
      const redirected = await v1({ cmd: "request.post", url: `${base}/post-redirect`, postData: "x=1" });
      expect(hits.filter(h => h.path === "/post").map(h => [h.method, h.body])).toEqual([
        ["POST", "a=1&b=two%2Bwords&c=%26&d=l1l2&e=&f=%E2%82%AC"],
        ["POST", ""],
      ]);
      expect(hitsFor("/post-redirect").map(h => [h.method, h.body])).toEqual([["POST", "x=1"]]);
      expect(redirected.body.solution.url).toBe(`${base}/page`);
    }));

    test("disableMedia blocks by upstream's URL extension list", () => strictly(async () => {
      hits.length = 0;
      const { body } = await v1({ cmd: "request.get", url: `${base}/media-ext`, disableMedia: true });
      expect(body.solution.response).toContain("media-ext");
      await Bun.sleep(300);
      expect(hitsFor("/m/").map(h => h.path).sort()).toEqual(["/m/d.php"]);
      // Chrome applies Network.setBlockedURLs to subresources, not to the page's own document (upstream too).
      expect((await v1({ cmd: "request.get", url: `${base}/m/a.png`, disableMedia: true })).body.solution.status).toBe(200);
      hits.length = 0;
      // The block list ends with the request.
      await v1({ cmd: "request.get", url: `${base}/media-ext` });
      await Bun.sleep(300);
      expect(hitsFor("/m/").map(h => h.path).sort()).toEqual(["/m/a.png", "/m/b.PNG", "/m/c.css", "/m/d.php"]);
    }));

    test("errors use upstream's prefix; a Cloudflare denial uses upstream's text", () => strictly(async () => {
      expect((await v1({ cmd: "request.get", url: `${base}/slow`, maxTimeout: 1500 })).body.message)
        .toBe("Error: Error solving the challenge. Timeout after 1.5 seconds.");
      expect((await v1({ cmd: "request.get", url: `${base}/cf-denied` })).body.message)
        .toBe("Error: Error solving the challenge. Cloudflare has blocked this request. Probably your IP is banned for this site, check in your web browser.");
      expect((await v1({ cmd: "request.get", url: `${base}/cf-challenge` })).body.message)
        .toBe("Error: Error solving the challenge. Site requires verification (Cloudflare challenge, cf-mitigated: challenge); this adapter could not clear the challenge.");
      expect((await v1({ cmd: "request.get", url: "file:///x" })).body.message).not.toContain("solving");
    }));

    test("implicit and TTL session creation use no proxy, as upstream; sessions.create uses PROXY_URL", () => strictly(async () => {
      const via = (body: any) => /<p id="via">([^<]*)<\/p>/.exec(body.solution?.response ?? "")?.[1];
      const saved = config.defaultProxy;
      config.defaultProxy = { server: plainUrl };
      const implicit = `strict-implicit-${crypto.randomUUID()}`;
      const created = `strict-created-${crypto.randomUUID()}`;
      try {
        const first = await v1({ cmd: "request.get", session: implicit, url: `${base}/page`, proxy: { url: authUrl, username: "fixture-user", password: "fixture-pass" } });
        expect(first.body.solution.response).toContain('<p id="cookie">');
        expect(via(first.body)).toBeUndefined();
        await v1({ cmd: "sessions.create", session: created });
        expect(via((await v1({ cmd: "request.get", session: created, url: "http://via-proxy.test/strict" })).body)).toStartWith("plain ");
        await Bun.sleep(20);
        const rotated = await v1({ cmd: "request.get", session: created, url: `${base}/page`, session_ttl_minutes: 0.0001 });
        expect(via(rotated.body)).toBeUndefined();
        expect(rotated.body.solution.response).toContain('<p id="cookie">');
        // One-off requests still take PROXY_URL.
        expect(via((await v1({ cmd: "request.get", url: "http://via-proxy.test/strict-oneoff" })).body)).toStartWith("plain ");
      } finally {
        config.defaultProxy = saved;
        await v1({ cmd: "sessions.destroy", session: implicit });
        await v1({ cmd: "sessions.destroy", session: created });
      }
    }));

    test("a disconnected client releases a strict session for the next request", () => strictly(async () => {
      const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
      const session = `strict-cancel-${crypto.randomUUID()}`;
      const cancel = new AbortController();
      const started = Promise.withResolvers<void>();
      navigationStarted = started.resolve;
      try {
        const request = fetch(new URL("/v1", api.url), {
          method: "POST", signal: cancel.signal, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cmd: "request.post", session, url: `${base}/slow`, postData: "a=1" }),
        });
        await started.promise;
        cancel.abort();
        await expect(request).rejects.toThrow();
        const next = await v1({ cmd: "request.get", session, url: `${base}/page`, maxTimeout: 3000 });
        expect(next.body.message).toBe("Challenge not detected!");
      } finally {
        navigationStarted = undefined;
        cancel.abort();
        await api.stop(true);
        await v1({ cmd: "sessions.destroy", session });
      }
    }));
  });

  describe("0.10 behavior", () => {
    const strictly = async <T>(run: () => Promise<T>) => {
      const saved = config.strictCompat;
      config.strictCompat = true;
      try {
        return await run();
      } finally {
        config.strictCompat = saved;
      }
    };
    const cookieText = (body: any) => /<p id="cookie">([^<]*)<\/p>/.exec(body.solution?.response ?? "")?.[1] ?? null;
    const png = (b64: string) => { const b = Buffer.from(b64, "base64"); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };

    test("a request cookie replaces the stale same-name cookie the URL sees, and nothing else", async () => {
      const session = `scoped-${crypto.randomUUID()}`;
      try {
        await v1({ cmd: "request.get", session, url: `${base}/scoped/set` });
        const replaced = await v1({ cmd: "request.get", session, url: `${base}/scoped/page`, cookies: [{ name: "scoped", value: "new" }] });
        expect(cookieText(replaced.body)?.split("; ").sort()).toEqual(["keep=1", "scoped=new"]);
        // The same name on a path this URL never saw is untouched.
        const elsewhere = await v1({ cmd: "request.get", session, url: `${base}/elsewhere/page` });
        expect(cookieText(elsewhere.body)?.split("; ").sort()).toEqual(["keep=1", "scoped=far", "scoped=new"]);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    });

    test("rollback restores rejected cookie updates and preserves unrelated changes", async () => {
      const session = `rollback-${crypto.randomUUID()}`;
      try {
        await v1({ cmd: "request.get", session, url: `${base}/scoped/set` });
        const { inSession, sessionContext } = await import("../src/browser");
        const context = await inSession(session, () => sessionContext(session, 0, new AbortController().signal, { create: () => undefined }));
        const addCookies = context.addCookies;
        context.addCookies = async cookies => {
          if (cookies.some(cookie => cookie.name === "bad")) {
            // Model the page setting an unrelated cookie while the request cookie update is in flight.
            await addCookies.call(context, [{ name: "page-cookie", value: "1", url: base }]);
          }
          return addCookies.call(context, cookies);
        };
        try {
          const refused = await v1({
            cmd: "request.get", session, url: `${base}/scoped/page`,
            cookies: [{ name: "scoped", value: "new" }, { name: "bad", value: "x;y" }],
          });
          expect(refused.http).toBe(500);
        } finally {
          context.addCookies = addCookies;
        }
        const after = await v1({ cmd: "request.get", session, url: `${base}/scoped/page` });
        expect(cookieText(after.body)?.split("; ").sort()).toEqual(["keep=1", "page-cookie=1", "scoped=old"]);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    });

    test("cookies are read after the wait, HTML and screenshot", async () => {
      const { body } = await v1({ cmd: "request.get", url: `${base}/late-cookie`, waitInSeconds: 1, returnScreenshot: true });
      expect(body.solution.cookies.map((c: any) => c.name)).toEqual(["late"]);
      // Upstream skips the wait for returnOnlyCookies, so the late cookie is not there yet.
      const quick = await v1({ cmd: "request.get", url: `${base}/late-cookie`, waitInSeconds: 1, returnOnlyCookies: true });
      expect(quick.body.solution.cookies).toEqual([]);
    });

    test("a page that keeps navigating is captured as one coherent document", async () => {
      for (let i = 0; i < 3; i++) {
        const { http, body } = await v1({ cmd: "request.get", url: `${base}/hop?n=0`, waitInSeconds: 0.3 + i * 0.07, maxTimeout: 20000 });
        expect(http).toBe(200);
        const n = new URL(body.solution.url).searchParams.get("n");
        expect(body.solution.headers["x-hop"]).toBe(n);
        expect(body.solution.response).toContain(`<p id="hop">hop ${n}</p>`);
      }
    });

    test("viewport: Playwright's 1280x720 by default, upstream's 1920x993 in strict mode", async () => {
      const plain = await v1({ cmd: "request.get", url: `${base}/page`, returnScreenshot: true });
      expect(png(plain.body.solution.screenshot)).toEqual([1280, 720]);
      await strictly(async () => {
        const strict = await v1({ cmd: "request.get", url: `${base}/page`, returnScreenshot: true });
        expect(png(strict.body.solution.screenshot)).toEqual([1920, 993]);
      });
    });

    test("strict: a fragment-only change keeps the document, its state and cookies", () => strictly(async () => {
      const session = `fragment-${crypto.randomUUID()}`;
      try {
        hits.length = 0;
        const first = await v1({ cmd: "request.get", session, url: `${base}/state` });
        const token = /<p id="token">([^<]+)<\/p>/.exec(first.body.solution.response)?.[1];
        const second = await v1({ cmd: "request.get", session, url: `${base}/state#part` });
        expect(second.body.message).toBe("Challenge not detected!");
        expect(second.body.solution.url).toBe(`${base}/state#part`);
        expect(second.body.solution.response).toContain(`<p id="token">${token}</p>`);
        expect(second.body.solution.cookies.map((c: any) => c.name)).toEqual(["state"]);
        expect(hitsFor("/state")).toHaveLength(1);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    }));

    test("strict: a fragment change preserves a document loaded between requests", () => strictly(async () => {
      const session = `idle-redirect-${crypto.randomUUID()}`;
      try {
        const first = await v1({ cmd: "request.get", session, url: `${base}/page` });
        expect(first.http).toBe(200);
        const { inSession, sessionContext } = await import("../src/browser");
        const context = await inSession(session, () => sessionContext(session, 0, new AbortController().signal, { create: () => undefined }));
        const [tab] = context.pages();
        hits.length = 0;
        await Promise.all([
          tab.waitForURL(`${base}/state`, { waitUntil: "load" }),
          tab.evaluate(url => { location.href = url; }, `${base}/state`),
        ]);
        const token = await tab.locator("#token").textContent();
        const fragment = await v1({ cmd: "request.get", session, url: `${base}/state#idle` });
        expect(fragment.http).toBe(200);
        expect(fragment.body.solution.url).toBe(`${base}/state#idle`);
        expect(fragment.body.solution.response).toContain(`<p id="token">${token}</p>`);
        expect(hitsFor("/state")).toHaveLength(1);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    }));

    test("strict: waitInSeconds reports the URL before the wait with the HTML and cookies after it", () => strictly(async () => {
      const session = `wait-redirect-${crypto.randomUUID()}`;
      try {
        hits.length = 0;
        const { body } = await v1({ cmd: "request.get", session, url: `${base}/delayed`, waitInSeconds: 1 });
        expect(body.solution.url).toBe(`${base}/delayed`);
        expect(body.solution.response).toContain("after-wait");
        expect(body.solution.cookies.map((c: any) => c.name)).toEqual(["delayed"]);

        const fragment = await v1({ cmd: "request.get", session, url: `${base}/after#part` });
        expect(fragment.http).toBe(200);
        expect(fragment.body.solution.url).toBe(`${base}/after#part`);
        expect(fragment.body.solution.response).toContain("after-wait");
        expect(hitsFor("/after")).toHaveLength(1);
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
      // Default mode reports the document the page ended on.
      config.strictCompat = false;
      const plain = await v1({ cmd: "request.get", url: `${base}/delayed`, waitInSeconds: 1 });
      expect(plain.body.solution.url).toBe(`${base}/after`);
    }));

    test("strict: an invalid cookie array is refused before any navigation", () => strictly(async () => {
      hits.length = 0;
      const { http, body } = await v1({
        cmd: "request.get", url: `${base}/page?atomic`, cookies: [{ name: "ok", value: "1" }, { name: "n", value: "v", expiry: 1.5 }],
      });
      expect(http).toBe(500);
      expect(body.message).toBe("Error: Error solving the challenge. Message: invalid argument: invalid 'expiry'");
      expect(hits.filter(h => h.path === "/page?atomic")).toEqual([]);
    }));

    test("strict: numeric session IDs and a negative TTL that replaces the session every time", () => strictly(async () => {
      try {
        await v1({ cmd: "request.get", session: 4242, url: `${base}/page` });
        expect(cookieText((await v1({ cmd: "request.get", session: 4242, url: `${base}/page` })).body)).toBe("server=1");
        expect((await v1({ cmd: "sessions.list" })).body.sessions).toContain(4242);
        expect((await v1({ cmd: "sessions.list" })).body.sessions).not.toContain("4242");
        const rotated = await v1({ cmd: "request.get", session: 4242, url: `${base}/page`, session_ttl_minutes: -1 });
        expect(cookieText(rotated.body)).toBe("");
      } finally {
        await v1({ cmd: "sessions.destroy", session: 4242 });
      }
    }));

    test("a malformed request proxy is ignored by an existing session and by strict implicit creation", async () => {
      const bad = { url: "invalid-malformed-url" };
      const session = `badproxy-${crypto.randomUUID()}`;
      try {
        await v1({ cmd: "sessions.create", session, proxy: { url: plainUrl } });
        const reused = await v1({ cmd: "request.get", session, url: "http://via-proxy.test/existing", proxy: bad });
        expect(reused.body.status).toBe("ok");
        expect(reused.body.solution.response).toContain("plain GET http://via-proxy.test/existing");
        expect((await v1({ cmd: "sessions.create", session, proxy: bad })).body.message).toBe("Session already exists.");
        await strictly(async () => {
          const implicit = `${session}-strict`;
          const r = await v1({ cmd: "request.get", session: implicit, url: `${base}/page`, proxy: bad });
          expect(r.body.message).toBe("Challenge not detected!");
          await v1({ cmd: "sessions.destroy", session: implicit });
        });
        const oneOff = await v1({ cmd: "request.get", url: `${base}/page`, proxy: bad });
        expect(oneOff.http).toBe(500);
        expect(oneOff.body.message).toContain("'proxy.url' is not a valid URL");
      } finally {
        await v1({ cmd: "sessions.destroy", session });
      }
    });

    const openssl = Bun.which("openssl");
    test.skipIf(!openssl)("IGNORE_CERTIFICATE_ERRORS applies to adapter tabs only: other contexts and Chrome's own tabs still verify", async () => {
      const dir = (await import("node:fs")).mkdtempSync(`${(await import("node:os")).tmpdir()}/fsp-tls-`);
      const made = Bun.spawnSync([openssl!, "req", "-x509", "-newkey", "rsa:2048", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`,
        "-sha256", "-days", "1", "-nodes", "-subj", "/CN=fixture", "-addext", `subjectAltName=IP:${fixtureHost}`]);
      expect(made.exitCode).toBe(0);
      const tls = Bun.serve({
        hostname: fixtureHost, port: 0, tls: { key: Bun.file(`${dir}/key.pem`), cert: Bun.file(`${dir}/cert.pem`) },
        fetch: () => new Response("<!doctype html><title>tls</title><p id='tls'>tls fixture</p>", { headers: { "content-type": "text/html" } }),
      });
      const url = `https://${fixtureHost}:${tls.port}/`;
      const session = `tls-${crypto.randomUUID()}`;
      const saved = config.ignoreCertificateErrors;
      try {
        const verified = await v1({ cmd: "request.get", url });
        expect(verified.http).toBe(500);
        expect(verified.body.message).toContain("ERR_CERT");
        config.ignoreCertificateErrors = true;
        expect((await v1({ cmd: "request.get", url })).body.solution.response).toContain("tls fixture");
        expect((await v1({ cmd: "request.get", session, url })).body.solution.response).toContain("tls fixture");
        config.ignoreCertificateErrors = false;
        // A context created without the option still verifies, while an ignoring tab is open on the same host.
        expect((await v1({ cmd: "request.get", url })).body.message).toContain("ERR_CERT");
        // So does a tab in Chrome's default context (Karakeep's in production).
        const { browser } = await import("../src/browser");
        const page = await (await browser()).contexts()[0].newPage();
        try {
          await expect(page.goto(url, { timeout: 10000 })).rejects.toThrow(/ERR_CERT/);
        } finally {
          await page.close();
        }
        // The session made with the option keeps it.
        expect((await v1({ cmd: "request.get", session, url })).body.solution.response).toContain("tls fixture");
      } finally {
        config.ignoreCertificateErrors = saved;
        await v1({ cmd: "sessions.destroy", session });
        tls.stop(true);
        (await import("node:fs")).rmSync(dir, { recursive: true, force: true });
      }
    }, 40000);

    test("the service starts against this Chrome with TEST_URL, logs redacted errors and scoped LOG_HTML, and cleans up", async () => {
      const before = (await pageTargets()).map(t => t.id).sort();
      const proc = Bun.spawn([process.execPath, "run", "src/server.ts"], {
        cwd: `${import.meta.dir}/..`,
        env: {
          PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", HOST: "127.0.0.1", PORT: "0",
          CHROME_ENDPOINT: config.chromeEndpoint, TEST_URL: `${base}/page?token=secret`, LOG_LEVEL: "debug", LOG_HTML: "true",
        },
        stdout: "pipe", stderr: "pipe",
      });
      const reader = proc.stdout.getReader();
      let out = "";
      const deadline = Date.now() + 20000;
      while (!/Listening on (http:\/\/\S+)/.test(out) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      const api = /Listening on (http:\/\/\S+)/.exec(out)?.[1];
      expect(api).toBeDefined();
      expect(out).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d INFO     Test successful! HTTP 200 from \S+\/page\?\*\*\* in/m);
      expect((await fetch(`${api}/ready`)).status).toBe(200);
      const post = (body: unknown) => fetch(`${api}/v1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post({ cmd: "request.get", url: `${base}/page?token=secret` })).status).toBe(200);
      expect((await post({ cmd: "request.get", url: "http://127.0.0.1:9/x?token=secret", maxTimeout: 5000 })).status).toBe(500);
      await Bun.sleep(200);
      proc.kill("SIGTERM");
      const rest = async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          out += new TextDecoder().decode(value);
        }
      };
      await rest();
      expect(await proc.exited).toBe(0);
      expect(out).toMatch(/DEBUG    Response HTML for \S+\/page\?\*\*\*:\n<!DOCTYPE html>/);
      expect(out).toMatch(/ERROR    Error: .* at http:\/\/127\.0\.0\.1:9\/x\?\*\*\*/);
      expect(out).not.toContain("secret");
      expect(out).toContain("Shutting down");
      expect((await pageTargets()).map(t => t.id).sort()).toEqual(before);
    }, 40000);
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
