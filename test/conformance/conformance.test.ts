/**
 * Paired conformance suite: the same ordinary client requests go to this adapter and to a real
 * FlareSolverr v3.5.2, and the observable results are compared. Run it with scripts/conformance.sh,
 * which starts both services (and the adapter once per runtime mode); opt in by hand with CONFORMANCE=1.
 *
 * Only locally served fixtures (./fixture.ts) and local forward-proxy stubs are requested. Nothing here
 * contacts a third-party site or involves a vendor's anti-bot challenge.
 *
 * Each case reports projections of what a client, the fixture server and the proxies observe:
 *   core   - must match in both runtime modes (content, final URL, cookies, what the server received).
 *   strict - must also match when the adapter runs with FLARESOLVERR_STRICT_COMPAT=true: messages,
 *            status, headers, exact field sets, every request the browser made.
 *   info   - recorded in the report only (e.g. generated IDs).
 * A case can declare a documented exception (README "Differences from FlareSolverr 3.5.2") for a mode:
 * there, its check asserts the documented difference instead of equality.
 *
 * Env:
 *   CONFORMANCE=1                    enable
 *   CONFORMANCE_MODE                 strict (default) or default: how the adapter under test was started
 *   CONFORMANCE_ADAPTER_URL          e.g. http://127.0.0.1:18191
 *   CONFORMANCE_UPSTREAM_URL         e.g. http://127.0.0.1:18192
 *   CONFORMANCE_*_METRICS_URL        optional Prometheus exporters of both services (both or neither)
 *   FIXTURE_HOST                     address both browsers use to reach the fixtures
 *   FIXTURE_BIND                     address the fixtures listen on (default FIXTURE_HOST)
 *   CONFORMANCE_TLS_KEY/_CERT        optional PEM files for the self-signed HTTPS fixture
 *   CONFORMANCE_REPORT               optional path for a JSON report of every observation
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { startFixture, startProxy, type Fixture, type Hit, type Proxy } from "./fixture";

const env = process.env;
const enabled = env.CONFORMANCE === "1";
type Mode = "strict" | "default";
const mode: Mode = env.CONFORMANCE_MODE === "default" || (!env.CONFORMANCE_MODE && env.CONFORMANCE_STRICT === "0") ? "default" : "strict";
const strict = mode === "strict";
const services = {
  upstream: (env.CONFORMANCE_UPSTREAM_URL ?? "").replace(/\/$/, ""),
  adapter: (env.CONFORMANCE_ADAPTER_URL ?? "").replace(/\/$/, ""),
} as const;
const metricsUrls = {
  upstream: (env.CONFORMANCE_UPSTREAM_METRICS_URL ?? "").replace(/\/$/, ""),
  adapter: (env.CONFORMANCE_ADAPTER_METRICS_URL ?? "").replace(/\/$/, ""),
};
type Service = keyof typeof services;

const CASE_TIMEOUT = 180_000;
const MAX_TIMEOUT = 60_000;

type Json = any; // Responses are compared structurally; fields are read defensively.
interface Reply { http: number; body: Json; allow: string | null; contentType: string | null }

async function http(service: Service, path: string, init: RequestInit = {}): Promise<Reply> {
  const res = await fetch(`${services[service]}${path}`, { ...init, signal: AbortSignal.timeout(MAX_TIMEOUT + 30_000) });
  const text = await res.text();
  let body: Json;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { unparsable: text.slice(0, 200) };
  }
  return { http: res.status, body, allow: res.headers.get("allow"), contentType: res.headers.get("content-type") };
}

const call = (service: Service, body: unknown, raw?: { contentType?: string; text?: string }) => http(service, "/v1", {
  method: "POST",
  headers: { "Content-Type": raw?.contentType ?? "application/json" },
  body: raw?.text ?? JSON.stringify(body),
});

/* ---------- projections ---------- */

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e: string) => entities[e]);

/** Text of the element with this id in returned HTML, or null. Fixture elements hold text only. */
function textOf(html: unknown, id: string) {
  if (typeof html !== "string") return null;
  const m = html.match(new RegExp(`<(\\w+) id="${id}"[^>]*>([\\s\\S]*?)</\\1>`));
  return m ? unescape(m[2]) : null;
}

function echoed(html: unknown): Hit | null {
  const text = textOf(html, "echo");
  return text === null ? null : (JSON.parse(text) as Hit);
}

/** A Cookie header as a sorted list, since cookie order is not part of either API. */
const cookieHeader = (value: string | null | undefined) =>
  value ? value.split(/;\s*/).filter(Boolean).sort() : [];

interface Ctx { base: string; token: string; hits: () => Hit[]; fixture: Fixture; proxies: Proxies }
interface Proxies { plain: Proxy; auth: Proxy }

const normalizer = (ctx: Ctx) => (value: unknown) => {
  if (typeof value !== "string") return value;
  let s = value.split(ctx.base).join("<base>").split(ctx.token).join("<token>");
  if (ctx.fixture.secureOrigin) s = s.split(ctx.fixture.secureOrigin).join("<tls>");
  return s.split(ctx.fixture.closedOrigin).join("<closed>").split(ctx.fixture.origin).join("<origin>");
};

/** Upstream escapes newlines in error messages as a literal "\n" and appends ChromeDriver's session info. */
const firstLine = (message: unknown) => (typeof message === "string" ? message.split("\\n")[0] : message);

function observedHit(hit: Hit | null | undefined, ctx: Ctx) {
  if (!hit) return null;
  const norm = normalizer(ctx);
  return {
    method: hit.method, path: norm(hit.path), query: hit.query, body: hit.body,
    contentType: hit.contentType?.split(";")[0] ?? null, cookie: cookieHeader(hit.cookie),
  };
}

/** Fields of a cookie both APIs define (Selenium's get_cookies and CDP): compared in every mode. */
function cookieCore(cookies: unknown, ctx: Ctx) {
  if (!Array.isArray(cookies)) return cookies ?? null;
  const norm = normalizer(ctx);
  return cookies
    .map((c: Json) => ({
      name: c.name, value: c.value, domain: c.domain, path: norm(c.path),
      // A cookie without a SameSite attribute is Lax in Chrome; core compares that effective value.
      // Selenium reports it as "Lax" while CDP omits it, so the raw value is compared in strict mode.
      httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite ?? "Lax",
      persistent: typeof c.expiry === "number",
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

const keys = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : typeof value;

function envelope(r: Reply) {
  const b = r.body ?? {};
  return {
    core: {
      http: r.http,
      status: b.status,
      version: b.version,
      timestamps: typeof b.startTimestamp === "number" && typeof b.endTimestamp === "number" && b.endTimestamp >= b.startTimestamp,
    },
    strict: { message: firstLine(b.message ?? b.error), keys: keys(b) },
  };
}

/** Projection of a request.get/request.post reply. */
function solution(r: Reply, ctx: Ctx, ids: string[] = []) {
  const s = r.body?.solution;
  const e = envelope(r);
  const norm = normalizer(ctx);
  const texts = Object.fromEntries(ids.map(id => [id, norm(textOf(s?.response, id))]));
  const hits = ctx.hits();
  return {
    core: {
      ...e.core,
      url: norm(s?.url),
      userAgent: typeof s?.userAgent,
      hasHtml: typeof s?.response === "string" && s.response.length > 0,
      texts,
      echo: observedHit(echoed(s?.response), ctx),
      cookies: cookieCore(s?.cookies, ctx),
      // The request the document finally came from, as the fixture server saw it.
      lastHit: observedHit(hits.at(-1), ctx),
    },
    strict: {
      ...e.strict,
      solutionKeys: keys(s),
      status: s?.status,
      headers: s?.headers ?? null,
      cookieKeys: Array.isArray(s?.cookies) ? [...new Set(s.cookies.flatMap((c: Json) => Object.keys(c)))].sort() : null,
      cookieSameSite: Array.isArray(s?.cookies)
        ? Object.fromEntries(s.cookies.map((c: Json) => [c.name, c.sameSite ?? null]).sort())
        : null,
      turnstile_token: s?.turnstile_token,
      // Every request the browser made for this call, in order (e.g. extra loads to set cookies).
      hits: hits.map(h => observedHit(h, ctx)),
    },
  };
}

/** PNG width and height of a base64 screenshot. */
const pngSize = (b64: unknown) => {
  if (typeof b64 !== "string") return null;
  const b = Buffer.from(b64, "base64");
  return b.subarray(1, 4).toString() === "PNG" ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null;
};

/* ---------- cases ---------- */

interface Observation { core: unknown; strict?: unknown; info?: unknown }
interface Exception {
  /** The modes in which this documented difference applies. */
  modes: Mode[];
  /** Where it is documented. */
  doc: string;
  /** Assert the documented difference. */
  check: (upstream: Json, adapter: Json) => void;
}
interface Case {
  name: string;
  run: (service: Service, ctx: Ctx) => Promise<Observation>;
  /** Fixture sanity checks on the upstream observation: stable expected values. */
  expectUpstream?: (obs: Json) => void;
  exception?: Exception;
  /** A reason to skip this case in this run (missing optional fixture). */
  skip?: () => string | undefined;
}

const nav = (cmd: "request.get" | "request.post", extra: Record<string, unknown> = {}) =>
  ({ cmd, maxTimeout: MAX_TIMEOUT, ...extra });

const page = (
  name: string, path: string, extra: Record<string, unknown> = {}, ids: string[] = [],
  expectUpstream?: (core: Json) => void, exception?: Exception,
): Case => ({
  name,
  run: async (service, ctx) => {
    const cmd = "postData" in extra ? "request.post" : "request.get";
    return solution(await call(service, nav(cmd, { url: `${ctx.base}${path}`, ...extra })), ctx, ids);
  },
  expectUpstream: expectUpstream && (obs => expectUpstream(obs.core)),
  exception,
});

const invalid = (name: string, body: unknown, raw?: { contentType?: string; text?: string }, exception?: Exception): Case => ({
  name,
  run: async service => envelope(await call(service, body, raw)),
  expectUpstream: obs => {
    expect(obs.core.status).toBe("error");
    expect(obs.core.http).toBe(500);
  },
  exception,
});

const ok = (core: Json) => {
  expect(core.http).toBe(200);
  expect(core.status).toBe("ok");
  expect(core.version).toBe("3.5.2");
};

/** Adapter-side expectation shared by checks: upstream kept going where the adapter refused. */
const errorEnvelope = (core: Json) => {
  expect(core.http).toBe(500);
  expect(core.status).toBe("error");
};

const withSession = async <T>(service: Service, ctx: Ctx, run: (session: string) => Promise<T>) => {
  const session = `conformance-${ctx.token}`;
  try {
    return await run(session);
  } finally {
    await call(service, { cmd: "sessions.destroy", session }).catch(() => {});
  }
};

/** Strict-mode Selenium cookie type errors: upstream navigates first, the adapter refuses before navigating. */
const cookieTypeError = (name: string, cookie: Record<string, unknown>, sameMessage = true): Case => ({
  name: `strict cookie types: ${name}`,
  run: async (service, ctx) => {
    const r = await call(service, nav("request.get", { url: `${ctx.base}/echo`, cookies: [cookie] }));
    const e = envelope(r);
    return { core: { http: r.http, status: r.body?.status, navigated: ctx.hits().length > 0 }, strict: { message: e.strict.message } };
  },
  expectUpstream: obs => errorEnvelope(obs.core),
  exception: {
    modes: ["default", "strict"],
    doc: "Differences: input cookie types; strict invalid cookie arrays are rejected before navigation",
    check: (upstream, adapter) => {
      expect(upstream.core.navigated).toBe(true);
      if (mode === "default") {
        // Default mode accepts the client's spelling (string booleans, numeric strings, any-case SameSite).
        expect(adapter.core).toMatchObject({ http: 200, status: "ok" });
        return;
      }
      expect(adapter.core).toEqual({ ...upstream.core, navigated: false });
      if (sameMessage) expect(adapter.strict).toEqual(upstream.strict);
      else expect(adapter.strict.message).toStartWith("Error: Error solving the challenge. ");
    },
  },
});

const cases: Case[] = [
  /* -- root and routing -- */
  {
    name: "GET / schema, HEAD and /health",
    run: async service => {
      const root = await http(service, "/");
      const head = await http(service, "/", { method: "HEAD" });
      const health = await http(service, "/health");
      return {
        core: {
          http: root.http, msg: root.body?.msg, version: root.body?.version, userAgent: typeof root.body?.userAgent,
          headless: /HeadlessChrome/.test(root.body?.userAgent ?? ""), keys: Object.keys(root.body ?? {}),
          head: head.http, health: { http: health.http, body: health.body },
        },
        info: { userAgent: root.body?.userAgent },
      };
    },
    expectUpstream: obs => {
      expect(obs.core.msg).toBe("FlareSolverr is ready!");
      expect(obs.core.keys).toEqual(["msg", "version", "userAgent"]);
      expect(obs.core.health).toEqual({ http: 200, body: { status: "ok" } });
    },
    exception: {
      modes: ["default"],
      doc: "API > GET /: default mode adds the `adapter` object",
      check: (upstream, adapter) => expect(adapter.core).toEqual({ ...upstream.core, keys: [...upstream.core.keys, "adapter"] }),
    },
  },
  {
    name: "routing: methods, Allow, unknown and percent-encoded paths",
    run: async service => {
      const at = async (path: string, method = "GET") => {
        const r = await http(service, path, { method });
        return { http: r.http, body: method === "HEAD" ? null : r.body, allow: r.allow };
      };
      const results = {
        postHealth: await at("/health", "POST"),
        getV1: await at("/v1"),
        headV1: await at("/v1", "HEAD"),
        optionsRoot: await at("/", "OPTIONS"),
        escaped: await at("/%68ealth"),
        unknown: await at("/this%20path"),
        quoted: await at("/it's"),
      };
      const allows = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.allow]));
      const core = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { http: v.http, body: v.body }]));
      return { core, strict: { allows } };
    },
    expectUpstream: obs => {
      expect(obs.core.postHealth).toEqual({ http: 405, body: { error: "Method not allowed.", status_code: 405 } });
      expect(obs.core.escaped).toEqual({ http: 200, body: { status: "ok" } });
      expect(obs.core.unknown.body.error).toBe("Not found: '/this path'");
    },
  },
  {
    name: "malformed JSON body",
    run: async service => {
      const r = await call(service, undefined, { text: "{" });
      return { core: { http: r.http, body: r.body } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 500, body: { error: "(400, 'Invalid JSON')" } }),
    exception: {
      modes: ["default"],
      doc: "API > POST /v1: default mode answers invalid JSON with 400 {error, status_code}",
      check: (_, adapter) => expect(adapter.core).toEqual({ http: 400, body: { error: "Invalid JSON", status_code: 400 } }),
    },
  },
  {
    name: "JSON body above Bottle's 100 KiB limit",
    run: async service => {
      const r = await call(service, { cmd: "sessions.list", padding: "o".repeat(110_000) });
      return { core: { http: r.http, body: r.body?.error ?? { status: r.body?.status } } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 500, body: "(413, 'Request entity too large')" }),
    exception: {
      modes: ["default"],
      doc: "API > POST /v1: default mode reads JSON bodies up to MAX_BODY_BYTES",
      check: (_, adapter) => expect(adapter.core).toEqual({ http: 200, body: { status: "ok" } }),
    },
  },
  {
    name: "falsy and non-object JSON bodies",
    run: async service => {
      const out: Record<string, unknown> = {};
      for (const text of ["false", "null", "[]", '"abc"', '[{"cmd":"sessions.list"}]']) {
        const r = await call(service, undefined, { text });
        out[text] = { http: r.http, shape: keys(r.body), message: r.body?.message ?? null };
      }
      return { core: out };
    },
    expectUpstream: obs => {
      expect(obs.core.false).toMatchObject({ http: 500, message: "Error: Request parameter 'cmd' is mandatory." });
      expect(obs.core['"abc"']).toEqual({ http: 500, shape: ["error"], message: null });
    },
    exception: {
      modes: ["default"],
      doc: "API > POST /v1: default mode reports any non-object body as an envelope error",
      check: (_, adapter) => {
        for (const value of Object.values(adapter.core) as Json[]) {
          expect(value).toMatchObject({ http: 500, message: "Error: Request body must be a JSON object." });
        }
      },
    },
  },
  {
    name: "JSON content-type spellings",
    run: async service => {
      const out: Record<string, unknown> = {};
      for (const type of ["Application/JSON", "application/json; charset=utf-8", "application/json-rpc"]) {
        const r = await call(service, undefined, { contentType: type, text: '{"cmd":"sessions.list"}' });
        out[type] = { http: r.http, status: r.body?.status };
      }
      return { core: out };
    },
  },
  invalid("non-JSON body", undefined, { contentType: "text/plain", text: "cmd=request.get" }),

  /* -- validation order and coercion -- */
  invalid("unknown cmd", { cmd: "request.bogus" }),
  invalid("missing cmd", {}),
  invalid("non-string cmd", { cmd: true }),
  invalid("request.get without url", { cmd: "request.get" }),
  invalid("request.post without postData", { cmd: "request.post", url: "http://127.0.0.1:9/never" }),
  invalid("request.post without url and postData", { cmd: "request.post" }),
  invalid("sessions.destroy of an unknown session", { cmd: "sessions.destroy", session: "conformance-missing-session" }),
  {
    name: "sessions.list with an invalid maxTimeout",
    run: async service => envelope(await call(service, { cmd: "sessions.list", maxTimeout: "x" })),
    expectUpstream: obs => expect(obs.core.http).toBe(500),
    exception: {
      modes: ["default"],
      doc: "Differences: maxTimeout coercion (default mode ignores it for sessions.list)",
      check: (_, adapter) => expect(adapter.core).toMatchObject({ http: 200, status: "ok" }),
    },
  },
  {
    name: "fractional maxTimeout",
    run: async (service, ctx) => envelope(await call(service, nav("request.get", { url: `${ctx.base}/slow`, maxTimeout: 150.9 }))),
    expectUpstream: obs => expect(obs.strict.message).toBe("Error: Error solving the challenge. Timeout after 0.15 seconds."),
  },
  {
    name: "boolean maxTimeout",
    run: async (service, ctx) => envelope(await call(service, nav("request.get", { url: `${ctx.base}/slow`, maxTimeout: true }))),
    expectUpstream: obs => expect(obs.strict.message).toBe("Error: Error solving the challenge. Timeout after 0.001 seconds."),
  },
  {
    name: "string waitInSeconds",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.base}/echo`, waitInSeconds: "0.02" }));
      return { core: { http: r.http, status: r.body?.status, navigated: ctx.hits().length > 0 }, strict: { message: envelope(r).strict.message } };
    },
    expectUpstream: obs => expect(obs.strict.message).toBe("Error: Error solving the challenge. '>' not supported between instances of 'str' and 'int'"),
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: waitInSeconds coercion; strict type errors are rejected before navigation",
      check: (upstream, adapter) => {
        expect(upstream.core).toMatchObject({ http: 500, navigated: true });
        if (mode === "default") return void expect(adapter.core).toEqual({ http: 200, status: "ok", navigated: true });
        expect(adapter.core).toEqual({ ...upstream.core, navigated: false });
        expect(adapter.strict).toEqual(upstream.strict);
      },
    },
  },
  page("truthy string returnOnlyCookies", "/set-cookies", { returnOnlyCookies: "false" }, [], core => expect(core.hasHtml).toBe(false), {
    modes: ["default"],
    doc: "Differences: boolean coercion (default mode reads \"false\" as false)",
    check: (_, adapter) => expect(adapter.core.hasHtml).toBe(true),
  }),
  {
    name: "numeric session IDs are distinct from strings",
    run: async (service, ctx) => {
      const id = 7_000_000 + Math.floor(Math.random() * 999_999);
      const plain = (r: Reply) => ({ ...envelope(r).core, message: r.body?.message, session: r.body?.session });
      try {
        const create = plain(await call(service, { cmd: "sessions.create", session: id }));
        const createString = plain(await call(service, { cmd: "sessions.create", session: String(id) }));
        const listed = (await call(service, { cmd: "sessions.list" })).body?.sessions?.filter((s: unknown) => s === id || s === String(id));
        const used = solution(await call(service, nav("request.get", { session: id, url: `${ctx.base}/html` })), ctx, ["marker"]).core;
        const destroy = plain(await call(service, { cmd: "sessions.destroy", session: id }));
        const left = (await call(service, { cmd: "sessions.list" })).body?.sessions?.filter((s: unknown) => s === id || s === String(id));
        const norm = (v: unknown) => (v === id ? "<number>" : v === String(id) ? "<string>" : v);
        return {
          core: {
            create: { ...create, session: norm(create.session) }, createString: { ...createString, session: norm(createString.session) },
            listed: listed?.map(norm), used: used.texts, destroy, left: left?.map(norm),
          },
        };
      } finally {
        await call(service, { cmd: "sessions.destroy", session: id }).catch(() => {});
        await call(service, { cmd: "sessions.destroy", session: String(id) }).catch(() => {});
      }
    },
    expectUpstream: obs => {
      expect(obs.core.listed).toEqual(["<number>", "<string>"]);
      expect(obs.core.left).toEqual(["<string>"]);
    },
  },
  {
    name: "generated and falsy session IDs",
    run: async service => {
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      const out: Record<string, unknown> = {};
      const generated: string[] = [];
      for (const [label, session] of [["absent", undefined], ["zero", 0], ["empty", ""]] as const) {
        const r = await call(service, { cmd: "sessions.create", ...(session !== undefined && { session }) });
        out[label] = { message: r.body?.message, uuid: uuid.test(String(r.body?.session)) };
        generated.push(r.body?.session);
        await call(service, { cmd: "sessions.destroy", session: r.body?.session }).catch(() => {});
      }
      // The UUID version differs by design (upstream uuid1, adapter uuid4): reported, not compared.
      return { core: out, info: { versions: generated.map(g => String(g)[14]) } };
    },
    expectUpstream: obs => expect(obs.core.absent).toEqual({ message: "Session created successfully.", uuid: true }),
  },

  /* -- pages, redirects, forms -- */
  page("GET server-rendered HTML", "/html", {}, ["marker"], core => {
    ok(core);
    expect(core.texts.marker).toBe("static fixture");
    expect(core.url).toBe("<base>/html");
  }),
  page("GET script-rendered DOM", "/js", {}, ["js"], core => expect(core.texts.js).toBe("rendered by script")),
  page("GET query string reaches the server", "/echo?a=1&b=two%20words&c=%C3%A9&d=x%2By", {}, [], core => {
    expect(core.echo.method).toBe("GET");
    expect(core.echo.query).toBe("?a=1&b=two%20words&c=%C3%A9&d=x%2By");
  }),
  page("GET 302 redirect", "/redirect/302", {}, [], core => expect(core.url).toBe("<base>/echo?after=302")),
  page("GET 301 redirect", "/redirect/301"),
  page("GET 308 redirect", "/redirect/308"),
  page("GET 302 then 301 redirect chain", "/chain", {}, [], core => expect(core.url).toBe("<base>/echo?after=301")),
  page("GET 404 page", "/status/404", {}, ["status"], core => expect(core.texts.status).toBe("fixture status 404")),
  page("GET 500 page", "/status/500", {}, ["status"]),
  page("POST simple form", "/echo", { postData: "a=1&b=2" }, [], core => {
    expect(core.echo.method).toBe("POST");
    expect(core.echo.contentType).toBe("application/x-www-form-urlencoded");
    expect(core.echo.body).toBe("a=1&b=2");
  }),
  // The default mode and upstream intentionally differ on literal plus and fields named submit.
  page("POST form encoding edge cases", "/echo", { postData: "amp=%26%3D%25&utf=caf%C3%A9&empty=" + (strict ? "&q=two+words&submit=go" : "") }),
  page("POST form value with a leading byte-order mark", "/echo", { postData: "a=%EF%BB%BFx&%EF%BB%BFb=1" }, [], core => {
    expect(core.echo.body).toBe("a=%EF%BB%BFx&%EF%BB%BFb=1");
  }),
  page("POST form field name with an encoded quote", "/echo", { postData: "a%22b=one" }, [], core => expect(core.echo.body).toBe("a=one"), {
    modes: ["default", "strict"],
    doc: "Differences: form encoding (the adapter keeps quotes inside field names)",
    check: (_, adapter) => expect(adapter.core.echo.body).toBe("a%22b=one"),
  }),
  {
    name: "POST to a URL with an encoded '#'",
    run: async (service, ctx) => solution(await call(service, nav("request.post", { url: `${ctx.base}/echo?tag=a%23b`, postData: "a=b" })), ctx),
    expectUpstream: obs => {
      expect(obs.core.url).toBe("<base>/echo?tag=a#b");
      expect(obs.core.echo.query).toBe("?tag=a");
    },
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: form encoding (the adapter sets the form action from the DOM, so %23 stays encoded)",
      check: (_, adapter) => {
        expect(adapter.core.url).toBe("<base>/echo?tag=a%23b");
        expect(adapter.core.echo.query).toBe("?tag=a%23b");
      },
    },
  },
  page("POST then 303 redirect becomes GET", "/redirect/303", { postData: "a=1" }, [], core => {
    expect(core.echo.method).toBe("GET");
  }),
  page("POST then 307 redirect keeps method and body", "/redirect/307", { postData: "a=1&b=two" }, [], core => {
    expect(core.echo.method).toBe("POST");
    expect(core.echo.body).toBe("a=1&b=two");
  }),
  {
    name: "POST with input cookies",
    run: async (service, ctx) => {
      const s = solution(await call(service, nav("request.post", { url: `${ctx.base}/echo`, postData: "a=1", cookies: [{ name: "c", value: "1" }] })), ctx);
      return { ...s, core: { ...s.core, posts: ctx.hits().filter(h => h.method === "POST").length } };
    },
    expectUpstream: obs => expect(obs.core.posts).toBe(2),
    exception: {
      modes: ["default"],
      doc: "Differences: requests with input cookies (strict mode submits the form twice, as upstream)",
      check: (upstream, adapter) => expect(adapter.core).toEqual({ ...upstream.core, posts: 1 }),
    },
  },

  /* -- cookies -- */
  page("request cookies are sent", "/echo", {
    cookies: [{ name: "sent", value: "abc" }, { name: "second", value: "d-e-f", path: "/" }],
  }, [], core => expect(core.echo.cookie).toEqual(["second=d-e-f", "sent=abc"])),
  page("Set-Cookie attributes are reported", "/set-cookies", {}, [], core => {
    expect(core.cookies.map((c: Json) => c.name)).toEqual(["http_only", "persistent", "plain", "scoped", "strict_site"]);
  }),
  page("returnOnlyCookies", "/set-cookies", { returnOnlyCookies: true }, [], core => expect(core.cookies.length).toBe(5)),
  page("document.cookie set by script", "/js-cookie", {}, ["js-cookie"], core => {
    expect(core.cookies.map((c: Json) => c.name)).toEqual(["from_js"]);
  }),
  page("cookies are read after waitInSeconds", "/late-cookie", { waitInSeconds: 1, returnScreenshot: true }, [], core => {
    expect(core.cookies.map((c: Json) => c.name)).toEqual(["late"]);
  }),
  page("returnOnlyCookies skips waitInSeconds", "/late-cookie", { waitInSeconds: 1, returnOnlyCookies: true }, [], core => {
    expect(core.cookies).toEqual([]);
  }),
  {
    name: "a request cookie replaces the stale path-scoped one the URL sees",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      await call(service, nav("request.get", { session, url: `${ctx.base}/set-cookies` }));
      const replaced = await call(service, nav("request.get", { session, url: `${ctx.base}/echo`, cookies: [{ name: "scoped", value: "new" }] }));
      const sent = observedHit(echoed(replaced.body?.solution?.response), ctx)?.cookie;
      const elsewhere = await call(service, nav("request.get", { session, url: `${ctx.base}/elsewhere` }));
      return {
        core: { sent, elsewhere: observedHit(echoed(elsewhere.body?.solution?.response), ctx)?.cookie },
        strict: { hits: ctx.hits().map(h => observedHit(h, ctx)) },
      };
    }),
    expectUpstream: obs => {
      expect(obs.core.sent).toContain("scoped=new");
      expect(obs.core.sent).not.toContain("scoped=five");
      expect(obs.core.elsewhere).toContain("far=eight");
    },
  },
  cookieTypeError("lower-case sameSite", { name: "probe", value: "v", sameSite: "lax" }, false),
  cookieTypeError("fractional expiry", { name: "probe", value: "v", expiry: Math.floor(Date.now() / 1000) + 86400.125 }),
  cookieTypeError("string expiry", { name: "probe", value: "v", expiry: String(Math.floor(Date.now() / 1000) + 86400) }),
  cookieTypeError("string httpOnly", { name: "probe", value: "v", httpOnly: "false" }),
  {
    name: "strict cookie types: empty name",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.base}/echo`, cookies: [{ name: "", value: "v" }] }));
      return { core: { http: r.http, status: r.body?.status, navigated: ctx.hits().length > 0 }, strict: { message: envelope(r).strict.message } };
    },
    expectUpstream: obs => expect(obs.strict.message).toBe("Error: Error solving the challenge. Cookie name cannot be empty"),
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: invalid cookie arrays are rejected before navigation",
      check: (upstream, adapter) => {
        expect(upstream.core.navigated).toBe(true);
        expect(adapter.core).toEqual({ ...upstream.core, navigated: false });
        if (mode === "strict") expect(adapter.strict).toEqual(upstream.strict);
      },
    },
  },
  {
    name: "cookie for another domain",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.base}/echo`, cookies: [{ name: "x", value: "1", domain: "other.invalid" }] }));
      return { core: { http: r.http, status: r.body?.status }, strict: { message: envelope(r).strict.message, hits: ctx.hits().length } };
    },
    expectUpstream: obs => expect(obs.strict.message).toBe("Error: Error solving the challenge. Message: invalid cookie domain: Cookie 'domain' mismatch"),
    exception: {
      modes: ["default"],
      doc: "Differences: requests with input cookies (default mode installs cookies for any domain before navigating)",
      check: (_, adapter) => expect(adapter.core).toEqual({ http: 200, status: "ok" }),
    },
  },

  /* -- navigation and capture -- */
  page("waitInSeconds", "/js", { waitInSeconds: 1 }, ["js"]),
  page("a page that navigates during waitInSeconds", "/delayed", { waitInSeconds: 1 }, ["stage"], core => {
    expect(core.url).toBe("<base>/delayed");
    expect(core.texts.stage).toBe("after-wait");
    expect(core.cookies.map((c: Json) => c.name)).toEqual(["delayed"]);
  }, {
    modes: ["default"],
    doc: "Differences: capture after waitInSeconds (default mode reports the final document's URL)",
    check: (upstream, adapter) => expect(adapter.core).toEqual({ ...upstream.core, url: "<base>/after" }),
  }),
  {
    name: "fragment-only navigation in a session",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      const first = await call(service, nav("request.get", { session, url: `${ctx.base}/state` }));
      const second = await call(service, nav("request.get", { session, url: `${ctx.base}/state#part` }));
      const token = (r: Reply) => textOf(r.body?.solution?.response, "token");
      return {
        core: {
          status: second.body?.status, url: normalizer(ctx)(second.body?.solution?.url),
          sameDocument: token(first) !== null && token(first) === token(second), loads: ctx.hits().filter(h => h.path === "/state").length,
        },
      };
    }),
    expectUpstream: obs => expect(obs.core).toEqual({ status: "ok", url: "<base>/state#part", sameDocument: true, loads: 1 }),
    exception: {
      modes: ["default"],
      doc: "Differences: fragment-only navigation (default mode loads a new document)",
      check: (upstream, adapter) => expect(adapter.core).toEqual({ ...upstream.core, sameDocument: false, loads: 2 }),
    },
  },
  {
    name: "204 No Content, then the session recovers",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      const temporary = await call(service, nav("request.get", { url: `${ctx.base}/nocontent` }));
      await call(service, nav("request.get", { session, url: `${ctx.base}/html` }));
      const inSession = await call(service, nav("request.get", { session, url: `${ctx.base}/nocontent` }));
      const after = await call(service, nav("request.get", { session, url: `${ctx.base}/html` }));
      return {
        core: {
          temporary: temporary.http, inSession: inSession.http,
          inSessionUrl: normalizer(ctx)(inSession.body?.solution?.url) ?? null, recovered: textOf(after.body?.solution?.response, "marker"),
        },
      };
    }),
    expectUpstream: obs => expect(obs.core).toMatchObject({ temporary: 200, inSession: 200, inSessionUrl: "<base>/html", recovered: "static fixture" }),
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: navigation errors (204, transport failures) are errors",
      check: (_, adapter) => expect(adapter.core).toEqual({ temporary: 500, inSession: 500, inSessionUrl: null, recovered: "static fixture" }),
    },
  },
  {
    name: "connection refused, then the session recovers",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      const url = `${ctx.fixture.closedOrigin}/c/${ctx.token}/x`;
      const failed = await call(service, nav("request.get", { session, url }));
      const after = await call(service, nav("request.get", { session, url: `${ctx.base}/html` }));
      return {
        core: { failed: envelope(failed).core, recovered: textOf(after.body?.solution?.response, "marker") },
        info: {
          message: firstLine(failed.body?.message),
          refusedPage: failed.body?.solution?.url === url && failed.body.solution.response?.includes("ERR_CONNECTION_REFUSED") === true,
        },
      };
    }),
    expectUpstream: obs => {
      expect(obs.core.recovered).toBe("static fixture");
      if (obs.core.failed.http === 200) {
        // The pinned image sometimes reports Chrome's error document as a successful solution.
        expect(obs.core.failed.status).toBe("ok");
        expect(obs.info.refusedPage).toBe(true);
      } else {
        errorEnvelope(obs.core.failed);
        expect(obs.info.message).toContain("net::ERR_CONNECTION_REFUSED");
      }
    },
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: a refused connection always returns an error",
      check: (upstream, adapter) => {
        expect(adapter.core).toEqual({ ...upstream.core, failed: { ...upstream.core.failed, http: 500, status: "error" } });
        expect(adapter.info.message).toContain("net::ERR_CONNECTION_REFUSED");
      },
    },
  },
  {
    name: "a port Chrome refuses to connect to",
    run: async (service, ctx) => {
      const host = new URL(ctx.fixture.origin).hostname;
      const r = await call(service, nav("request.get", { url: `http://${host}:1/c/${ctx.token}/x` }));
      return { core: { http: r.http, status: r.body?.status }, info: { message: firstLine(r.body?.message), url: r.body?.solution?.url } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 200, status: "ok" }),
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: navigation errors (204, transport failures) are errors",
      check: (_, adapter) => {
        expect(adapter.core).toEqual({ http: 500, status: "error" });
        expect(adapter.info.message).toContain("ERR_UNSAFE_PORT");
      },
    },
  },
  {
    name: "data: URL",
    run: async service => {
      const r = await call(service, nav("request.get", { url: "data:text/html,%3Cp%3Elocal%3C%2Fp%3E" }));
      return { core: { http: r.http, status: r.body?.status } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 200, status: "ok" }),
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: only http(s) URLs are navigated",
      check: (_, adapter) => expect(adapter.core).toEqual({ http: 500, status: "error" }),
    },
  },
  {
    name: "self-signed HTTPS",
    skip: () => (fixtureRef?.secureOrigin ? undefined : "no CONFORMANCE_TLS_KEY/CERT"),
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.fixture.secureOrigin}/c/${ctx.token}/html` }));
      return { core: { http: r.http, marker: textOf(r.body?.solution?.response, "marker") }, info: { message: r.body?.message } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 200, marker: "static fixture" }),
    exception: {
      modes: ["default", "strict"],
      doc: "Chrome and TLS: certificate errors fail unless IGNORE_CERTIFICATE_ERRORS=true",
      check: (_, adapter) => {
        expect(adapter.core).toEqual({ http: 500, marker: null });
        expect(adapter.info.message).toContain("ERR_CERT_AUTHORITY_INVALID");
      },
    },
  },

  /* -- sessions and deadlines -- */
  {
    name: "session lifecycle, cookie jar and storage",
    run: async (service, ctx) => {
      const session = `conformance-${ctx.token}`;
      const norm = normalizer(ctx);
      const sessionsOf = (r: Reply) =>
        Array.isArray(r.body?.sessions) ? r.body.sessions.filter((s: string) => s === session).map(norm) : r.body?.sessions;
      const steps: Record<string, Json> = {};
      let rawSameSite: unknown = null;
      const plain = (r: Reply) => ({ ...envelope(r).core, message: r.body?.message, session: norm(r.body?.session) });
      try {
        steps.create = plain(await call(service, { cmd: "sessions.create", session }));
        steps.createAgain = plain(await call(service, { cmd: "sessions.create", session }));
        steps.listed = sessionsOf(await call(service, { cmd: "sessions.list" }));
        const set = await call(service, nav("request.get", { session, url: `${ctx.base}/set-cookies` }));
        steps.setCookies = cookieCore(set.body?.solution?.cookies, ctx);
        rawSameSite = (set.body?.solution?.cookies ?? []).map((c: Json) => [c.name, c.sameSite ?? null]).sort();
        const sent = await call(service, nav("request.get", { session, url: `${ctx.base}/echo` }));
        steps.cookieHeaderInSession = observedHit(echoed(sent.body?.solution?.response), ctx)?.cookie;
        const storage = [];
        for (let i = 0; i < 2; i++) {
          const r = await call(service, nav("request.get", { session, url: `${ctx.base}/storage` }));
          storage.push(textOf(r.body?.solution?.response, "storage"));
        }
        steps.storage = storage;
        steps.destroy = plain(await call(service, { cmd: "sessions.destroy", session }));
        steps.destroyAgain = plain(await call(service, { cmd: "sessions.destroy", session }));
        steps.listedAfter = sessionsOf(await call(service, { cmd: "sessions.list" }));
      } finally {
        await call(service, { cmd: "sessions.destroy", session }).catch(() => {});
      }
      // Session messages are part of both APIs' contract, so they are compared in every mode.
      return { core: steps, strict: { setCookiesSameSite: rawSameSite } };
    },
    expectUpstream: obs => {
      const core = obs.core;
      expect(core.create.message).toBe("Session created successfully.");
      expect(core.listed).toHaveLength(1);
      expect(core.cookieHeaderInSession).toContain("plain=one");
      expect(core.storage[0]).toBe("local=1 session=1");
      expect(core.destroy.message).toBe("The session has been removed.");
      expect(core.destroyAgain.status).toBe("error");
      expect(core.listedAfter).toEqual([]);
    },
  },
  {
    name: "a negative TTL replaces the session",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      await call(service, nav("request.get", { session, url: `${ctx.base}/set-cookies` }));
      const r = await call(service, nav("request.get", { session, url: `${ctx.base}/echo`, session_ttl_minutes: -1 }));
      return { core: { status: r.body?.status, cookie: observedHit(echoed(r.body?.solution?.response), ctx)?.cookie } };
    }),
    expectUpstream: obs => expect(obs.core).toEqual({ status: "ok", cookie: [] }),
    exception: {
      modes: ["default"],
      doc: "Differences: session TTL (default mode ignores a negative TTL)",
      check: (_, adapter) => expect(adapter.core.cookie).toContain("plain=one"),
    },
  },
  {
    name: "temporary requests do not share cookies",
    run: async (service, ctx) => {
      await call(service, nav("request.get", { url: `${ctx.base}/set-cookies` }));
      const r = await call(service, nav("request.get", { url: `${ctx.base}/echo` }));
      return { core: { cookie: observedHit(echoed(r.body?.solution?.response), ctx)?.cookie } };
    },
    expectUpstream: obs => expect(obs.core.cookie).toEqual([]),
  },
  {
    name: "deadline, then the session recovers",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      const late = await call(service, nav("request.get", { session, url: `${ctx.base}/slow`, maxTimeout: 1500 }));
      const after = await call(service, nav("request.get", { session, url: `${ctx.base}/html` }));
      return {
        core: { late: envelope(late).core, recovered: textOf(after.body?.solution?.response, "marker") },
        strict: { message: firstLine(late.body?.message) },
      };
    }),
    expectUpstream: obs => {
      expect(obs.core.late.http).toBe(500);
      expect(obs.strict.message).toBe("Error: Error solving the challenge. Timeout after 1.5 seconds.");
      expect(obs.core.recovered).toBe("static fixture");
    },
  },

  /* -- screenshots -- */
  {
    name: "screenshot viewport",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.base}/html`, returnScreenshot: true }));
      const only = await call(service, nav("request.get", { url: `${ctx.base}/html`, returnScreenshot: true, returnOnlyCookies: true }));
      return { core: { size: pngSize(r.body?.solution?.screenshot), withOnlyCookies: pngSize(only.body?.solution?.screenshot) } };
    },
    expectUpstream: obs => expect(obs.core.size).toEqual([1920, 993]),
    exception: {
      modes: ["default"],
      doc: "Differences: viewport (default mode keeps Playwright's 1280x720)",
      check: (_, adapter) => expect(adapter.core).toEqual({ size: [1280, 720], withOnlyCookies: [1280, 720] }),
    },
  },

  /* -- verification outcomes and media (documented differences, harmless local pages) -- */
  {
    name: "disableMedia in a session applies per request",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      const img = (r: Reply) => /data-img="([^"]+)"/.exec(r.body?.solution?.response ?? "")?.[1] ?? null;
      const blocked = await call(service, nav("request.get", { session, url: `${ctx.base}/media`, disableMedia: true }));
      const next = await call(service, nav("request.get", { session, url: `${ctx.base}/media`, disableMedia: false }));
      return { core: { blocked: img(blocked), next: img(next) } };
    }),
    expectUpstream: obs => expect(obs.core).toEqual({ blocked: "blocked", next: "blocked" }),
    exception: {
      modes: ["default", "strict"],
      doc: "Differences: disableMedia applies to its own request only",
      check: (_, adapter) => expect(adapter.core).toEqual({ blocked: "blocked", next: "loaded" }),
    },
  },
  {
    name: "a plain page titled 'Access denied'",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.base}/deny-title` }));
      return { core: { http: r.http, status: r.body?.status }, info: { message: r.body?.message } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 500, status: "error" }),
    exception: {
      modes: ["default", "strict"],
      doc: "Verification and access-denial pages: denials need the vendor's headers and page structure",
      check: (_, adapter) => expect(adapter.core).toEqual({ http: 200, status: "ok" }),
    },
  },
  {
    name: "a plain page titled 'Just a moment...' that renames itself",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.base}/moment` }));
      return { core: { http: r.http, status: r.body?.status, solved: r.body?.message === "Challenge solved!" }, info: { message: r.body?.message } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 200, status: "ok", solved: true }),
    exception: {
      modes: ["default", "strict"],
      doc: "Verification and access-denial pages: a title alone is not a challenge",
      check: (_, adapter) => {
        expect(adapter.core).toEqual({ http: 200, status: "ok", solved: false });
        expect(adapter.info.message).toBe(strict ? "Challenge not detected!" : "Page rendered by Chrome.");
      },
    },
  },

  /* -- proxy routing (local forward-proxy stubs) -- */
  // Proxied targets use a port nothing listens on: a request that bypasses the proxy fails locally
  // (connection refused) instead of resolving a name.
  {
    name: "explicit request proxy",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.fixture.closedOrigin}/c/${ctx.token}/via`, proxy: { url: ctx.proxies.plain.url } }));
      return { core: { http: r.http, via: textOf(r.body?.solution?.response, "via") } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 200, via: "proxy GET" }),
  },
  {
    name: "request proxy with credentials, or with null credentials",
    run: async (service, ctx) => {
      const target = `${ctx.fixture.closedOrigin}/c/${ctx.token}/via`;
      const auth = await call(service, nav("request.get", {
        url: target, proxy: { url: ctx.proxies.auth.url, username: "fixture-user", password: "fixture-pass" },
      }));
      const nulls = await call(service, nav("request.get", { url: target, proxy: { url: ctx.proxies.plain.url, username: null, password: null } }));
      const via = (r: Reply) => textOf(r.body?.solution?.response, "via");
      return {
        core: { auth: via(auth), authenticated: ctx.proxies.auth.hits(ctx.token).some(h => h.auth), nulls: via(nulls) },
        info: { auth: firstLine(auth.body?.message), nulls: firstLine(nulls.body?.message) },
      };
    },
    exception: {
      modes: ["default", "strict"],
      doc: "Proxies: credentials are applied to the context's proxy (upstream's per-browser extension is not reliably active for the first navigation)",
      check: (_, adapter) => expect(adapter.core).toEqual({ auth: "auth GET", authenticated: true, nulls: "proxy GET" }),
    },
  },
  {
    name: "all-null proxy (Prowlarr)",
    run: async (service, ctx) => {
      const r = await call(service, nav("request.get", { url: `${ctx.base}/html`, proxy: { url: null, username: null, password: null } }));
      return { core: { http: r.http, marker: textOf(r.body?.solution?.response, "marker") }, info: { message: r.body?.message } };
    },
    expectUpstream: obs => expect(obs.core).toEqual({ http: 500, marker: null }),
    exception: {
      modes: ["default", "strict"],
      doc: "Proxies: an all-null proxy means no explicit proxy (PROXY_URL, else direct)",
      check: (_, adapter) => expect(adapter.core).toEqual({ http: 200, marker: "static fixture" }),
    },
  },
  {
    name: "an existing session ignores the request proxy, even a malformed one",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      await call(service, { cmd: "sessions.create", session });
      const again = await call(service, { cmd: "sessions.create", session, proxy: { url: "invalid-malformed-url" } });
      const r = await call(service, nav("request.get", { session, url: `${ctx.base}/html`, proxy: { url: "invalid-malformed-url" } }));
      const proxied = await call(service, nav("request.get", { session, url: `${ctx.base}/html`, proxy: { url: ctx.proxies.plain.url } }));
      return {
        core: {
          again: again.body?.message, malformed: textOf(r.body?.solution?.response, "marker"),
          proxied: textOf(proxied.body?.solution?.response, "marker"),
        },
      };
    }),
    expectUpstream: obs => expect(obs.core).toEqual({ again: "Session already exists.", malformed: "static fixture", proxied: "static fixture" }),
  },
  {
    name: "a session created by a request and the request's proxy",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      const r = await call(service, nav("request.get", { session, url: `${ctx.base}/html`, proxy: { url: ctx.proxies.plain.url } }));
      return { core: { via: textOf(r.body?.solution?.response, "via") ? "proxy" : textOf(r.body?.solution?.response, "marker") ? "direct" : null } };
    }),
    expectUpstream: obs => expect(obs.core).toEqual({ via: "direct" }),
    exception: {
      modes: ["default"],
      doc: "Proxies: default mode creates the session with the request's proxy",
      check: (_, adapter) => expect(adapter.core).toEqual({ via: "proxy" }),
    },
  },
  {
    name: "TTL replacement of a proxied session",
    run: async (service, ctx) => withSession(service, ctx, async session => {
      const route = (r: Reply) => (textOf(r.body?.solution?.response, "via") ? "proxy" : textOf(r.body?.solution?.response, "marker") ? "direct" : null);
      await call(service, { cmd: "sessions.create", session, proxy: { url: ctx.proxies.plain.url } });
      const before = await call(service, nav("request.get", { session, url: `${ctx.base}/html` }));
      await Bun.sleep(50);
      const rotated = await call(service, nav("request.get", { session, url: `${ctx.base}/html`, session_ttl_minutes: 0.0001 }));
      return { core: { before: route(before), rotated: route(rotated) } };
    }),
    expectUpstream: obs => expect(obs.core).toEqual({ before: "proxy", rotated: "direct" }),
    exception: {
      modes: ["default"],
      doc: "Proxies: default mode keeps a session's proxy across TTL replacement",
      check: (_, adapter) => expect(adapter.core).toEqual({ before: "proxy", rotated: "proxy" }),
    },
  },

  /* -- Prometheus exporter -- */
  {
    name: "metrics: negotiation, methods and families",
    skip: () => (metricsUrls.upstream && metricsUrls.adapter ? undefined : "no metrics URLs"),
    run: async service => {
      const base = metricsUrls[service];
      const types: Record<string, string | null> = {};
      for (const accept of ["", "application/openmetrics-text", "application/openmetrics-text;version=1.0.0", "text/plain;version=1.0.0", "application/openmetrics-text;version=0.0.1"]) {
        types[accept || "(none)"] = (await fetch(`${base}/metrics`, { headers: accept ? { accept } : {} })).headers.get("content-type");
      }
      const post = await fetch(`${base}/metrics`, { method: "POST", body: "" });
      const options = await fetch(`${base}/metrics`, { method: "OPTIONS" });
      const om = await (await fetch(`${base}/metrics`, { headers: { accept: "application/openmetrics-text;version=1.0.0" } })).text();
      const text = await (await fetch(`${base}/metrics`)).text();
      const families = (body: string) => body.split("\n").filter(l => l.startsWith("# TYPE ")).map(l => l.slice(7))
        .filter(l => !l.startsWith("python_")).sort();
      return {
        core: {
          types, post: { http: post.status, allow: post.headers.get("allow"), body: await post.text() },
          options: { http: options.status, allow: options.headers.get("allow") },
          openMetrics: { families: families(om), eof: om.endsWith("# EOF\n") }, text: { families: families(text), eof: text.includes("# EOF") },
        },
        // Python's runtime collectors have no equivalent in a Bun process.
        info: { python: text.split("\n").filter(l => l.startsWith("# TYPE python_")).length },
      };
    },
  },
  {
    name: "metrics: what is counted, and how",
    skip: () => (metricsUrls.upstream && metricsUrls.adapter ? undefined : "no metrics URLs"),
    run: async service => {
      const counters = async () => {
        const body = await (await fetch(`${metricsUrls[service]}/metrics`)).text();
        return Object.fromEntries(body.split("\n").filter(l => l.startsWith("flaresolverr_request_total{"))
          .map(l => { const [k, v] = l.split(" "); return [k, Number(v)]; }));
      };
      const before = await counters();
      await call(service, { cmd: "sessions.list" });
      await call(service, undefined, { contentType: "text/plain", text: "cmd=sessions.list" });
      await call(service, undefined, { text: "{" });
      await call(service, { cmd: "request.get", url: "bad_url", maxTimeout: 5000 });
      const after = await counters();
      const delta = Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]).filter(([, d]) => d !== 0));
      return { core: { delta } };
    },
    expectUpstream: obs => expect(obs.core.delta).toEqual({
      'flaresolverr_request_total{domain="unknown",result="unknown"}': 1,
      'flaresolverr_request_total{domain="None",result="error"}': 1,
    }),
    exception: {
      modes: ["default"],
      doc: "Prometheus exporter: default mode counts every /v1 call and labels unknown hosts `unknown`",
      check: (_, adapter) => expect(adapter.core.delta).toEqual({
        'flaresolverr_request_total{domain="unknown",result="unknown"}': 1,
        'flaresolverr_request_total{domain="unknown",result="error"}': 2,
      }),
    },
  },
];

/* ---------- runner ---------- */

const report: Array<{
  name: string; exception?: string; skipped?: string; upstreamRetries?: string[]; upstream?: Observation; adapter?: Observation;
}> = [];

/**
 * Upstream's own Selenium races (its form-submit script navigates while it looks up <html>, an element
 * goes stale mid-read). Only an upstream observation carrying one of these is re-run, at most twice,
 * and each retry is recorded in the report; adapter observations are never retried.
 */
const upstreamRace = /no such element: Unable to locate element|stale element reference|target frame detached/;
let fixtureRef: Fixture | undefined;

describe.skipIf(!enabled)(`conformance with FlareSolverr 3.5.2 (${mode} mode)`, () => {
  let fixture: Fixture;
  let proxies: Proxies;

  const ctxFor = (): Ctx => {
    const token = crypto.randomUUID();
    return { token, base: `${fixture.origin}/c/${token}`, hits: () => fixture.hits(token), fixture, proxies };
  };

  beforeAll(async () => {
    for (const [name, url] of Object.entries(services)) {
      if (!url) throw new Error(`CONFORMANCE_${name.toUpperCase()}_URL is not set.`);
    }
    if (!env.FIXTURE_HOST) throw new Error("FIXTURE_HOST must be an address of this machine that both browsers can reach.");
    const bind = env.FIXTURE_BIND || env.FIXTURE_HOST;
    const tls = env.CONFORMANCE_TLS_KEY && env.CONFORMANCE_TLS_CERT
      ? { key: readFileSync(env.CONFORMANCE_TLS_KEY, "utf8"), cert: readFileSync(env.CONFORMANCE_TLS_CERT, "utf8") }
      : undefined;
    fixture = startFixture(bind, Number(env.FIXTURE_PORT || 0), env.FIXTURE_HOST, { tls });
    fixtureRef = fixture;
    proxies = {
      plain: startProxy(bind, env.FIXTURE_HOST, "proxy"),
      auth: startProxy(bind, env.FIXTURE_HOST, "auth", "fixture-user:fixture-pass"),
    };
    // The adapter must really run in the mode under test (GET / shows `adapter` only in default mode).
    const root = await http("adapter", "/");
    if (("adapter" in (root.body ?? {})) !== (mode === "default")) {
      throw new Error(`CONFORMANCE_MODE=${mode}, but the adapter at ${services.adapter} runs in the other mode (FLARESOLVERR_STRICT_COMPAT).`);
    }
    // Preflight: each service is up and its browser reaches the fixture.
    for (const service of Object.keys(services) as Service[]) {
      const ctx = ctxFor();
      const r = await call(service, nav("request.get", { url: `${ctx.base}/html` })).catch(e => ({ http: 0, body: String(e) }) as Reply);
      if (r.body?.status !== "ok" || ctx.hits().length === 0) {
        throw new Error(`${service} at ${services[service]} could not load ${ctx.base}/html (HTTP ${r.http}: ${JSON.stringify(r.body).slice(0, 300)}). ` +
          "Check that FIXTURE_HOST is reachable from that service's browser.");
      }
    }
  }, CASE_TIMEOUT);

  afterAll(() => {
    fixture?.stop();
    proxies?.plain.stop();
    proxies?.auth.stop();
    if (env.CONFORMANCE_REPORT) writeFileSync(env.CONFORMANCE_REPORT, JSON.stringify({ mode, strict, cases: report }, null, 2));
  });

  for (const c of cases) {
    test(c.name, async () => {
      const entry: (typeof report)[number] = { name: c.name };
      report.push(entry);
      const skipped = c.skip?.();
      if (skipped) {
        entry.skipped = skipped;
        console.warn(`conformance: skipped "${c.name}": ${skipped}`);
        return;
      }
      entry.upstream = await c.run("upstream", ctxFor());
      for (let retry = 0; retry < 2 && upstreamRace.test(JSON.stringify(entry.upstream)); retry++) {
        (entry.upstreamRetries ??= []).push(JSON.stringify(entry.upstream).match(upstreamRace)![0]);
        console.warn(`conformance: retrying upstream for "${c.name}" after its own Selenium race`);
        entry.upstream = await c.run("upstream", ctxFor());
      }
      entry.adapter = await c.run("adapter", ctxFor());
      c.expectUpstream?.(entry.upstream);
      if (c.exception?.modes.includes(mode)) {
        entry.exception = c.exception.doc;
        c.exception.check(entry.upstream, entry.adapter);
        return;
      }
      expect(entry.adapter.core).toEqual(entry.upstream.core as Json);
      if (strict && entry.upstream.strict !== undefined) expect(entry.adapter.strict).toEqual(entry.upstream.strict as Json);
    }, CASE_TIMEOUT);
  }
});
