/**
 * Deterministic HTTP fixtures for the paired conformance suite. Everything is served by this process;
 * no page loads a third-party resource, and no page carries a vendor's challenge markers or headers
 * (no cf-* headers, no challenge scripts). A few pages use plain titles that upstream's title-only
 * detection reacts to; they exist to document that difference.
 *
 * Every URL is under /c/<token>/, one token per request sent to a service, so the requests the
 * fixture observes can be attributed to that one /v1 call and URLs can be compared across services.
 */
import type { Socket } from "bun";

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

const page = (body: string, init: ResponseInit = {}, title = "Conformance fixture") => {
  const headers = new Headers(init.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("x-fixture", "conformance");
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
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
/** A 1x1 PNG. */
const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/qb0AAAAASUVORK5CYII=", "base64"));

export interface FixtureOptions {
  /** PEM key and certificate for an HTTPS twin of the fixture (self-signed; optional). */
  tls?: { key: string; cert: string };
}

/**
 * @param bind      address to listen on
 * @param port      0 for a random free port
 * @param advertise address the browsers use in URLs (default: bind)
 */
export function startFixture(bind: string, port = 0, advertise = bind, options: FixtureOptions = {}) {
  const hits = new Map<string, Hit[]>();

  const fetch = async (req: Request) => {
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
    // Subresources are served but not counted as document requests.
    if (path !== "/image.png") hits.set(token, [...(hits.get(token) ?? []), hit]);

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
      case "/elsewhere":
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
            ["set-cookie", `far=eight; Path=/c/${token}/elsewhere`],
          ],
        });
      case "/js-cookie":
        return page(`<p id="js-cookie"></p><script>document.cookie = "from_js=seven; path=/"; document.getElementById("js-cookie").textContent = document.cookie;</script>`);
      case "/late-cookie":
        // A cookie a script sets while the client waits (waitInSeconds).
        return page(`<p id="late">late</p><script>setTimeout(() => { document.cookie = "late=nine; path=/"; }, 300);</script>`);
      case "/storage":
        return page(storageScript);
      case "/delayed":
        // Navigates by itself shortly after load: a client waiting (waitInSeconds) sees the next page.
        return page(`<p id="stage">before-wait</p><script>setTimeout(() => { location.href = "after"; }, 250);</script>`);
      case "/after":
        return page('<p id="stage">after-wait</p>', { headers: { "set-cookie": "delayed=1; Path=/" } });
      case "/state":
        // Script state that survives only within one document.
        return page(`<p id="token"></p><script>document.getElementById("token").textContent = Math.random().toString(36).slice(2);</script>`);
      case "/image.png":
        return new Response(png, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
      case "/media":
        return page(`<img src="image.png?${Math.random()}" onload="document.body.dataset.img='loaded'" onerror="document.body.dataset.img='blocked'">`);
      case "/nocontent":
        return new Response(null, { status: 204 });
      case "/slow":
        await Bun.sleep(3000);
        return page('<p id="slow">slow</p>');
      case "/deny-title":
        // An ordinary page whose title starts with "Access denied" (no vendor headers or structure).
        return page('<p id="deny">plain page</p>', {}, "Access denied | conformance fixture");
      case "/moment":
        // An ordinary page whose title reads "Just a moment..." until a script changes it.
        return page(`<p id="moment">plain page</p><script>setTimeout(() => { document.title = "Fixture ready"; }, 500);</script>`, {}, "Just a moment...");
    }
    return new Response("not found", { status: 404 });
  };

  const server = Bun.serve({ hostname: bind, port, fetch });
  const secure = options.tls ? Bun.serve({ hostname: bind, port: 0, tls: options.tls, fetch }) : undefined;
  // A port nothing listens on, for connection failures.
  const closed = Bun.serve({ hostname: bind, port: 0, fetch: () => new Response() });
  const closedPort = closed.port;
  closed.stop(true);
  const host = advertise.includes(":") ? `[${advertise}]` : advertise;

  return {
    origin: `http://${host}:${server.port}`,
    secureOrigin: secure ? `https://${host}:${secure.port}` : undefined,
    closedOrigin: `http://${host}:${closedPort}`,
    port: server.port,
    hits: (token: string) => hits.get(token) ?? [],
    stop: () => { server.stop(true); secure?.stop(true); },
  };
}

export type Fixture = ReturnType<typeof startFixture>;

/**
 * A forward-proxy stub for plain-HTTP absolute-form requests. It never contacts the target: it answers
 * itself, so a page that shows its marker proves the browser went through this proxy. CONNECT is
 * refused. With `credentials`, requests without matching Basic Proxy-Authorization get a 407.
 */
export function startProxy(bind: string, advertise = bind, name = "proxy", credentials?: string) {
  const hits = new Map<string, Array<{ method: string; target: string; auth: boolean }>>();
  const expected = credentials ? `Basic ${btoa(credentials)}` : undefined;
  const respond = (socket: Socket<{ head: string }>, head: string) => {
    const [requestLine, ...lines] = head.split("\r\n");
    const [method, target = ""] = requestLine.split(" ");
    const auth = lines.find(l => l.toLowerCase().startsWith("proxy-authorization:"))?.slice(20).trim();
    const token = target.match(/\/c\/([A-Za-z0-9-]+)\//)?.[1] ?? "";
    const ok = method !== "CONNECT" && (!expected || auth === expected);
    if (method !== "CONNECT" && (ok || !auth)) hits.set(token, [...(hits.get(token) ?? []), { method, target, auth: !!auth }]);
    const body = ok ? `<!DOCTYPE html><html><head><title>Proxy fixture</title></head><body><p id="via">${name} ${method}</p></body></html>` : "";
    const status = method === "CONNECT" ? "502 Bad Gateway" : ok ? "200 OK" : "407 Proxy Authentication Required";
    socket.end([
      `HTTP/1.1 ${status}`, "Content-Type: text/html; charset=utf-8",
      ...(status.startsWith("407") ? ['Proxy-Authenticate: Basic realm="fixture"'] : []),
      `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close", "", body,
    ].join("\r\n"));
  };
  const server = Bun.listen<{ head: string }>({
    hostname: bind,
    port: 0,
    socket: {
      open(socket) { socket.data = { head: "" }; },
      data(socket, chunk) {
        socket.data.head += Buffer.from(chunk).toString("latin1");
        if (socket.data.head.includes("\r\n\r\n")) respond(socket, socket.data.head);
      },
      error() {},
    },
  });
  const host = advertise.includes(":") ? `[${advertise}]` : advertise;
  return {
    url: `http://${host}:${server.port}`,
    hits: (token: string) => hits.get(token) ?? [],
    stop: () => server.stop(true),
  };
}

export type Proxy = ReturnType<typeof startProxy>;
