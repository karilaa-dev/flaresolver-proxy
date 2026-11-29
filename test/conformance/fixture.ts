/**
 * Deterministic HTTP fixture for the paired conformance suite. Everything is served by this
 * process; no page loads a third-party resource, and nothing resembles an anti-bot challenge
 * (neutral titles, no cf-* headers, no 403/503 interstitials).
 *
 * Every URL is under /c/<token>/, one token per request sent to a service, so the requests the
 * fixture observes can be attributed to that one /v1 call and URLs can be compared across services.
 */

export interface Hit {
  method: string;
  path: string; // Without the /c/<token> prefix.
  query: string;
  cookie: string | null;
  contentType: string | null;
  body: string;
}

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const page = (body: string, init: ResponseInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("x-fixture", "conformance");
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Conformance fixture</title></head><body>${body}</body></html>`,
    { ...init, headers },
  );
};

/** Server-observed request, rendered so that both services return it inside their HTML. */
const echo = (hit: Hit, init?: ResponseInit) => page(`<pre id="echo">${escape(JSON.stringify(hit))}</pre>`, init);

const storageScript = `<p id="storage"></p><script>
  const local = Number(localStorage.getItem("n") || 0) + 1;
  const session = Number(sessionStorage.getItem("n") || 0) + 1;
  localStorage.setItem("n", String(local));
  sessionStorage.setItem("n", String(session));
  document.getElementById("storage").textContent = "local=" + local + " session=" + session;
</script>`;

const redirectCodes = new Set([301, 302, 303, 307, 308]);

/**
 * @param bind      address to listen on
 * @param port      0 for a random free port
 * @param advertise address the browsers use in URLs (default: bind)
 */
export function startFixture(bind: string, port = 0, advertise = bind) {
  const hits = new Map<string, Hit[]>();

  const server = Bun.serve({
    hostname: bind,
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const match = url.pathname.match(/^\/c\/([A-Za-z0-9-]+)(\/.*)$/);
      if (!match) return new Response("not found", { status: 404 });
      const [, token, path] = match;
      // Browsers ask for a favicon on their own schedule; keep it out of the observed requests.
      if (path === "/favicon.ico") return new Response(null, { status: 204 });
      const hit: Hit = {
        method: req.method,
        path,
        query: url.search,
        cookie: req.headers.get("cookie"),
        contentType: req.headers.get("content-type"),
        body: req.method === "GET" || req.method === "HEAD" ? "" : await req.text(),
      };
      hits.set(token, [...(hits.get(token) ?? []), hit]);

      const redirect = path.match(/^\/redirect\/(\d{3})$/);
      if (redirect && redirectCodes.has(Number(redirect[1]))) {
        return new Response(null, { status: Number(redirect[1]), headers: { location: `/c/${token}/echo?after=${redirect[1]}` } });
      }
      const status = path.match(/^\/status\/(\d{3})$/);
      if (status) return page(`<p id="status">fixture status ${status[1]}</p>`, { status: Number(status[1]) });

      switch (path) {
        case "/html":
          return page('<h1 id="marker">static fixture</h1><p>Plain server-rendered HTML.</p>');
        case "/js":
          // Content that exists only after scripts run.
          return page(`<div id="root"></div><script>document.getElementById("root").innerHTML = '<p id="js">rendered by script</p>';</script>`);
        case "/echo":
          return echo(hit);
        case "/chain":
          return new Response(null, { status: 302, headers: { location: "redirect/301" } });
        case "/set-cookies":
          // Cookie attributes the server chooses; Max-Age is far enough out to be stable during a run.
          return echo(hit, {
            headers: [
              ["set-cookie", "plain=one; Path=/"],
              ["set-cookie", "persistent=two; Path=/; Max-Age=86400"],
              ["set-cookie", "http_only=three; Path=/; HttpOnly"],
              ["set-cookie", "strict_site=four; Path=/; SameSite=Strict"],
              ["set-cookie", `scoped=five; Path=/c/${token}/`],
              ["set-cookie", "other_path=six; Path=/elsewhere"],
            ],
          });
        case "/js-cookie":
          return page(`<p id="js-cookie"></p><script>document.cookie = "from_js=seven; path=/"; document.getElementById("js-cookie").textContent = document.cookie;</script>`);
        case "/storage":
          return page(storageScript);
      }
      return new Response("not found", { status: 404 });
    },
  });

  return {
    origin: `http://${advertise.includes(":") ? `[${advertise}]` : advertise}:${server.port}`,
    port: server.port,
    hits: (token: string) => hits.get(token) ?? [],
    stop: () => server.stop(true),
  };
}

export type Fixture = ReturnType<typeof startFixture>;
