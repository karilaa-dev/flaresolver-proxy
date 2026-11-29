/**
 * Paired conformance suite: the same ordinary client requests go to this adapter and to a real
 * FlareSolverr v3.5.2, and the observable results are compared. Run it with
 * scripts/conformance.sh, which starts both services; opt in by hand with CONFORMANCE=1.
 *
 * Only locally served fixtures (./fixture.ts) are requested. Nothing here contacts a third-party
 * site or involves an anti-bot challenge.
 *
 * Each case reports two projections of what a client and the fixture server observe:
 *   core   - must match in every mode (content, final URL, cookies, what the server received).
 *   strict - must also match when CONFORMANCE_STRICT=1 (the default), i.e. against an adapter run
 *            with FLARESOLVERR_STRICT_COMPAT=true: messages, status, headers and exact field sets.
 *
 * Env:
 *   CONFORMANCE=1                  enable
 *   CONFORMANCE_ADAPTER_URL        e.g. http://127.0.0.1:18191
 *   CONFORMANCE_UPSTREAM_URL       e.g. http://127.0.0.1:18192
 *   FIXTURE_HOST                   address both browsers use to reach the fixture
 *   FIXTURE_BIND                   address the fixture listens on (default FIXTURE_HOST)
 *   CONFORMANCE_STRICT             1 (default) or 0
 *   CONFORMANCE_REPORT             optional path for a JSON report of every observation
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { startFixture, type Fixture, type Hit } from "./fixture";

const env = process.env;
const enabled = env.CONFORMANCE === "1";
const strict = (env.CONFORMANCE_STRICT ?? "1") !== "0";
const services = {
  upstream: (env.CONFORMANCE_UPSTREAM_URL ?? "").replace(/\/$/, ""),
  adapter: (env.CONFORMANCE_ADAPTER_URL ?? "").replace(/\/$/, ""),
} as const;
type Service = keyof typeof services;

const CASE_TIMEOUT = 180_000;
const MAX_TIMEOUT = 60_000;

type Json = any; // Responses are compared structurally; fields are read defensively.
interface Reply { http: number; body: Json }

async function call(service: Service, body: unknown, raw?: { contentType?: string; text?: string }): Promise<Reply> {
  const res = await fetch(`${services[service]}/v1`, {
    method: "POST",
    headers: { "Content-Type": raw?.contentType ?? "application/json" },
    body: raw?.text ?? JSON.stringify(body),
    signal: AbortSignal.timeout(MAX_TIMEOUT + 30_000),
  });
  const text = await res.text();
  try {
    return { http: res.status, body: JSON.parse(text) };
  } catch {
    return { http: res.status, body: { unparsable: text.slice(0, 200) } };
  }
}

async function get(service: Service, path: string): Promise<Reply> {
  const res = await fetch(`${services[service]}${path}`, { signal: AbortSignal.timeout(30_000) });
  return { http: res.status, body: await res.json().catch(() => null) };
}

/* ---------- projections ---------- */

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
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

interface Ctx { base: string; token: string; hits: () => Hit[] }

const normalizer = (ctx: Ctx) => (value: unknown) =>
  typeof value === "string" ? value.split(ctx.base).join("<base>").split(ctx.token).join("<token>") : value;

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
    strict: { message: b.message, keys: keys(b) },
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

/* ---------- cases ---------- */

interface Observation { core: unknown; strict: unknown }
interface Case {
  name: string;
  run: (service: Service, ctx: Ctx) => Promise<Observation>;
  /** Fixture sanity checks on the upstream observation: stable expected values. */
  expectUpstream?: (core: Json) => void;
}

const nav = (cmd: "request.get" | "request.post", extra: Record<string, unknown> = {}) =>
  ({ cmd, maxTimeout: MAX_TIMEOUT, ...extra });

const page = (name: string, path: string, extra: Record<string, unknown> = {}, ids: string[] = [], expectUpstream?: Case["expectUpstream"]): Case => ({
  name,
  run: async (service, ctx) => {
    const cmd = "postData" in extra ? "request.post" : "request.get";
    return solution(await call(service, nav(cmd, { url: `${ctx.base}${path}`, ...extra })), ctx, ids);
  },
  expectUpstream,
});

const invalid = (name: string, body: unknown, raw?: { contentType?: string; text?: string }): Case => ({
  name,
  run: async service => envelope(await call(service, body, raw)),
  expectUpstream: core => {
    expect(core.status).toBe("error");
    expect(core.http).toBe(500);
  },
});

const ok = (core: Json) => {
  expect(core.http).toBe(200);
  expect(core.status).toBe("ok");
  expect(core.version).toBe("3.5.2");
};

const cases: Case[] = [
  {
    name: "GET / and /health",
    run: async service => {
      const root = await get(service, "/");
      const health = await get(service, "/health");
      return {
        core: { http: root.http, msg: root.body?.msg, version: root.body?.version, userAgent: typeof root.body?.userAgent, health },
        strict: {},
      };
    },
    expectUpstream: core => {
      expect(core.msg).toBe("FlareSolverr is ready!");
      expect(core.health).toEqual({ http: 200, body: { status: "ok" } });
    },
  },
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
  }),
  // The default mode and upstream intentionally differ on literal plus and fields named submit.
  page("POST form encoding edge cases", "/echo", { postData: "amp=%26%3D%25&utf=caf%C3%A9&empty=" + (strict ? "&q=two+words&submit=go" : "") }),
  page("POST then 303 redirect becomes GET", "/redirect/303", { postData: "a=1" }, [], core => {
    expect(core.echo.method).toBe("GET");
  }),
  page("POST then 307 redirect keeps method and body", "/redirect/307", { postData: "a=1&b=two" }, [], core => {
    expect(core.echo.method).toBe("POST");
    expect(core.echo.body).toBe("a=1&b=two");
  }),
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
  page("waitInSeconds", "/js", { waitInSeconds: 1 }, ["js"]),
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
    expectUpstream: core => {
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
    name: "temporary requests do not share cookies",
    run: async (service, ctx) => {
      await call(service, nav("request.get", { url: `${ctx.base}/set-cookies` }));
      const r = await call(service, nav("request.get", { url: `${ctx.base}/echo` }));
      return { core: { cookie: observedHit(echoed(r.body?.solution?.response), ctx)?.cookie }, strict: {} };
    },
    expectUpstream: core => expect(core.cookie).toEqual([]),
  },
  invalid("unknown cmd", { cmd: "request.bogus" }),
  invalid("missing cmd", {}),
  invalid("request.get without url", { cmd: "request.get" }),
  invalid("request.post without postData", { cmd: "request.post", url: "http://127.0.0.1:9/never" }),
  invalid("sessions.destroy of an unknown session", { cmd: "sessions.destroy", session: "conformance-missing-session" }),
  invalid("non-JSON body", undefined, { contentType: "text/plain", text: "cmd=request.get" }),
];

/* ---------- runner ---------- */

const report: Array<{ name: string; upstream?: Observation; adapter?: Observation }> = [];

describe.skipIf(!enabled)("conformance with FlareSolverr 3.5.2", () => {
  let fixture: Fixture;

  const ctxFor = (): Ctx => {
    const token = crypto.randomUUID();
    return { token, base: `${fixture.origin}/c/${token}`, hits: () => fixture.hits(token) };
  };

  beforeAll(async () => {
    for (const [name, url] of Object.entries(services)) {
      if (!url) throw new Error(`CONFORMANCE_${name.toUpperCase()}_URL is not set.`);
    }
    if (!env.FIXTURE_HOST) throw new Error("FIXTURE_HOST must be an address of this machine that both browsers can reach.");
    fixture = startFixture(env.FIXTURE_BIND || env.FIXTURE_HOST, Number(env.FIXTURE_PORT || 0), env.FIXTURE_HOST);
    // Preflight: each service is up and its browser reaches the fixture.
    for (const service of Object.keys(services) as Service[]) {
      const ctx = ctxFor();
      const r = await call(service, nav("request.get", { url: `${ctx.base}/html` })).catch(e => ({ http: 0, body: String(e) }));
      if (r.body?.status !== "ok" || ctx.hits().length === 0) {
        throw new Error(`${service} at ${services[service]} could not load ${ctx.base}/html (HTTP ${r.http}: ${JSON.stringify(r.body).slice(0, 300)}). ` +
          "Check that FIXTURE_HOST is reachable from that service's browser.");
      }
    }
  }, CASE_TIMEOUT);

  afterAll(() => {
    fixture?.stop();
    if (env.CONFORMANCE_REPORT) writeFileSync(env.CONFORMANCE_REPORT, JSON.stringify({ strict, cases: report }, null, 2));
  });

  for (const c of cases) {
    test(c.name, async () => {
      const entry: (typeof report)[number] = { name: c.name };
      report.push(entry);
      entry.upstream = await c.run("upstream", ctxFor());
      entry.adapter = await c.run("adapter", ctxFor());
      c.expectUpstream?.(entry.upstream.core);
      expect(entry.adapter.core).toEqual(entry.upstream.core as Json);
      if (strict) expect(entry.adapter.strict).toEqual(entry.upstream.strict as Json);
    }, CASE_TIMEOUT);
  }
});
