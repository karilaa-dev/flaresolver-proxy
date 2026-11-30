/** HTTP envelope tests that never reach Chrome. */
import { describe, expect, test } from "bun:test";
import { adapterVersion, compatVersion, config } from "../src/config";
import { isCloudflareChallenge } from "../src/browser";
import { AccessDenied, classifyBlock, seleniumCookie, VerificationRequired, type PageSignals } from "../src/compat";
import { render, record, resultOf } from "../src/metrics";
import { handle } from "../src/server";

const call = async (path: string, init?: RequestInit) => {
  const res = await handle(new Request(`http://local${path}`, init));
  return { http: res.status, headers: res.headers, body: (await res.json()) as any };
};
const v1 = (body: unknown, contentType = "application/json") =>
  call("/v1", { method: "POST", headers: { "Content-Type": contentType }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("routes", () => {
  test("unknown paths and methods use Bottle's error body", async () => {
    expect(await call("/wrong")).toMatchObject({ http: 404, body: { error: "Not found: '/wrong'", status_code: 404 } });
    const getV1 = await call("/v1");
    expect(getV1).toMatchObject({ http: 405, body: { error: "Method not allowed.", status_code: 405 } });
    expect(getV1.headers.get("allow")).toBe("POST");
    expect((await call("/health", { method: "POST" })).http).toBe(405);
  });

  test("/health is liveness like upstream", async () => {
    const res = await call("/health");
    expect(res).toMatchObject({ http: 200, body: { status: "ok" } });
    expect(res.headers.get("x-adapter")).toBe(`karakeep-flaresolverr/${adapterVersion}`);
  });
});

describe("/v1 errors", () => {
  test("validation failures are HTTP 500 envelopes with the compatibility version", async () => {
    const { http, body } = await v1({ cmd: "request.bad", url: "https://x" });
    expect(http).toBe(500);
    expect(body.status).toBe("error");
    expect(body.message).toBe("Error: Request parameter 'cmd' = 'request.bad' is invalid.");
    expect(body.version).toBe(compatVersion);
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(body.endTimestamp).toBeGreaterThanOrEqual(body.startTimestamp);
  });

  test("bodies that are not JSON", async () => {
    expect(await v1("{", "application/json")).toMatchObject({ http: 400, body: { error: "Invalid JSON", status_code: 400 } });
    expect((await v1("", "application/json")).body.message).toBe("Error: Request parameter 'cmd' is mandatory.");
    const plain = await v1({ cmd: "sessions.list" }, "text/plain");
    expect(plain.http).toBe(500);
    expect(plain.body.message).toStartWith("Error: Request parameter 'cmd' is mandatory.");
  });

  test("unknown or missing session on destroy", async () => {
    expect((await v1({ cmd: "sessions.destroy", session: "nope" })).body.message).toBe("Error: The session doesn't exist.");
    expect((await v1({ cmd: "sessions.destroy" })).body.message).toBe("Error: The session doesn't exist.");
  });

  test("invalid tabs_till_verify is a validation error, not a challenge error", async () => {
    const { http, body } = await v1({ cmd: "request.get", url: "https://x", tabs_till_verify: 1.5 });
    expect(http).toBe(500);
    expect(body.message).toContain("'tabs_till_verify' must be a non-negative integer");
    expect(body.solution).toBeUndefined();
  });

  test("sessions.list envelope", async () => {
    expect(await v1({ cmd: "sessions.list" })).toMatchObject({ http: 200, body: { status: "ok", message: "", sessions: [] } });
  });
});

describe("cf-mitigated", () => {
  test("only the challenge value is a verification signal", () => {
    expect(isCloudflareChallenge("challenge")).toBe(true);
    expect(isCloudflareChallenge(" Challenge ")).toBe(true);
    expect(isCloudflareChallenge("other, challenge")).toBe(true);
    expect(isCloudflareChallenge("other\nchallenge")).toBe(true);
    expect(isCloudflareChallenge(null)).toBe(false);
    expect(isCloudflareChallenge("")).toBe(false);
    expect(isCloudflareChallenge("block")).toBe(false);
    expect(isCloudflareChallenge("challenged")).toBe(false);
  });
});

describe("metrics", () => {
  test("upstream result mapping", () => {
    expect(resultOf("Challenge solved!")).toBe("solved");
    expect(resultOf("Challenge not detected!")).toBe("not_detected");
    expect(resultOf("Error: x")).toBe("error");
    expect(resultOf("Page rendered by Chrome.")).toBe("unknown");
  });

  test("exposition uses upstream names, labels and buckets", async () => {
    const enabled = config.prometheusEnabled;
    config.prometheusEnabled = true;
    try {
      record("example.com", "Error: boom", 12.5);
      await v1({ cmd: "request.get", url: "https://metrics.test/", tabs_till_verify: 1.5 });
      const text = render();
      expect(text).toContain("# TYPE flaresolverr_request_total counter");
      expect(text).toContain('flaresolverr_request_total{domain="example.com",result="error"} 1.0');
      expect(text).toContain('flaresolverr_request_total{domain="metrics.test",result="error"} 1.0');
      expect(text).toContain('flaresolverr_request_duration_bucket{domain="example.com",le="10.0"} 0.0');
      expect(text).toContain('flaresolverr_request_duration_bucket{domain="example.com",le="25.0"} 1.0');
      expect(text).toContain('flaresolverr_request_duration_bucket{domain="example.com",le="+Inf"} 1.0');
      expect(text).toContain('flaresolverr_request_duration_sum{domain="example.com"} 12.5');
      expect(text).toMatch(/flaresolverr_request_created\{domain="example.com",result="error"\} \d/);
    } finally {
      config.prometheusEnabled = enabled;
    }
  });
});

describe("passive identification", () => {
  const none: PageSignals = {
    title: "", cfChallengeOptions: false, cfOrchestrate: false, cfChallengeForm: false, cfErrorPage: false, ddosGuardCheck: false,
  };
  const cf = { server: "cloudflare", "cf-ray": "8f-AMS" };
  const challenge = { ...none, title: "Just a moment...", cfChallengeOptions: true, cfOrchestrate: true };

  test("Cloudflare challenge pages need Cloudflare headers, a challenge status and page structure", () => {
    expect(classifyBlock(403, cf, challenge)).toMatchObject({ kind: "verification", vendor: "Cloudflare" });
    expect(classifyBlock(503, { server: "cloudflare" }, { ...none, title: "just a moment...", cfChallengeForm: true })?.kind).toBe("verification");
    // Localized title: two structural markers suffice.
    expect(classifyBlock(403, cf, { ...challenge, title: "Einen Moment bitte..." })?.kind).toBe("verification");
    expect(classifyBlock(200, cf, challenge)).toBeUndefined();
    expect(classifyBlock(403, {}, challenge)).toBeUndefined();
    expect(classifyBlock(403, cf, { ...none, title: "Just a moment..." })).toBeUndefined();
    expect(classifyBlock(403, cf, { ...none, title: "Login", cfOrchestrate: true })).toBeUndefined();
  });

  test("Cloudflare denial pages are distinct and need a denial title and the branded error page", () => {
    const denied = { ...none, title: "Attention Required! | Cloudflare", cfErrorPage: true };
    expect(classifyBlock(403, cf, denied)).toEqual({ kind: "denial", vendor: "Cloudflare", evidence: "Cloudflare block page, HTTP 403" });
    expect(classifyBlock(403, cf, { ...denied, title: "Access denied | example.com used Cloudflare to restrict access" })?.kind).toBe("denial");
    expect(classifyBlock(522, cf, { ...denied, title: "example.com | 522: Connection timed out" })).toBeUndefined();
    expect(classifyBlock(403, cf, { ...denied, title: "example.com | 522: Connection timed out" })).toBeUndefined();
    expect(classifyBlock(403, cf, { ...denied, cfErrorPage: false })).toBeUndefined();
    expect(classifyBlock(500, cf, denied)).toBeUndefined();
    // A legacy captcha challenge with the same title is verification, not denial.
    expect(classifyBlock(403, cf, { ...denied, cfChallengeForm: true })?.kind).toBe("verification");
  });

  test("DDoS-Guard needs its server header, exact title and check endpoint", () => {
    const page = { ...none, title: "DDoS-Guard", ddosGuardCheck: true };
    expect(classifyBlock(403, { server: "ddos-guard" }, page)).toMatchObject({ kind: "verification", vendor: "DDoS-Guard" });
    expect(classifyBlock(403, {}, page)).toBeUndefined();
    expect(classifyBlock(200, { server: "ddos-guard" }, { ...page, ddosGuardCheck: false })).toBeUndefined();
    expect(classifyBlock(200, { server: "ddos-guard" }, { ...page, title: "Shop | DDoS-Guard" })).toBeUndefined();
  });

  test("errors name the vendor and distinguish denial from verification", () => {
    expect(new VerificationRequired().message).toBe("Site requires verification (Cloudflare challenge, cf-mitigated: challenge); this adapter could not clear the challenge.");
    const denial = new AccessDenied({ kind: "denial", vendor: "Cloudflare", evidence: "Cloudflare block page, HTTP 403" });
    expect(denial.message).toBe("Access denied by Cloudflare (Cloudflare block page, HTTP 403); this is a block, not a verification challenge.");
  });
});

describe("strict compatibility envelope", () => {
  test("Selenium cookie shape", () => {
    const base = { name: "n", value: "v", domain: "x", path: "/", httpOnly: false, secure: true };
    expect(seleniumCookie({ ...base, expires: 1900000000.7, session: false, sameSite: "Lax" }))
      .toEqual({ domain: "x", expiry: 1900000000, httpOnly: false, name: "n", path: "/", sameSite: "Lax", secure: true, value: "v" });
    expect(Object.keys(seleniumCookie({ ...base, expires: -1, session: true }))).toEqual(["domain", "httpOnly", "name", "path", "sameSite", "secure", "value"]);
  });

  test("validation errors are not wrapped as challenge errors", async () => {
    const saved = config.strictCompat;
    config.strictCompat = true;
    try {
      const { http, body } = await v1({ cmd: "request.get", url: "file:///etc/passwd" });
      expect(http).toBe(500);
      expect(body.message).toBe("Error: 'url' must use http or https.");
      expect((await v1({ cmd: "request.get" })).body.message).toBe("Error: Request parameter 'url' is mandatory in 'request.get' command.");
    } finally {
      config.strictCompat = saved;
    }
  });
});

describe("routing like Bottle", () => {
  test("paths are percent-decoded before routing; 404s name the decoded path in Python's repr", async () => {
    expect((await call("/%68ealth")).body).toEqual({ status: "ok" });
    expect((await call("/this%20path")).body).toEqual({ error: "Not found: '/this path'", status_code: 404 });
    expect((await call("/it's")).body.error).toBe(`Not found: "/it's"`);
    expect((await call("/caf%C3%A9")).body.error).toBe("Not found: '/café'");
    expect((await call("/health/")).http).toBe(404);
  });

  test("HEAD is answered as GET; other methods get 405 with the route's Allow", async () => {
    expect((await handle(new Request("http://local/health", { method: "HEAD" }))).status).toBe(200);
    expect((await handle(new Request("http://local/v1", { method: "HEAD" }))).headers.get("allow")).toBe("POST");
    expect((await call("/", { method: "OPTIONS" })).headers.get("allow")).toBe("GET, HEAD");
  });
});

describe("strict HTTP contract (FLARESOLVERR_STRICT_COMPAT)", () => {
  const strictly = async <T>(run: () => Promise<T>) => {
    const saved = config.strictCompat;
    config.strictCompat = true;
    try {
      return await run();
    } finally {
      config.strictCompat = saved;
    }
  };
  const raw = async (body: string | Uint8Array<ArrayBuffer>, contentType = "application/json") => {
    const res = await handle(new Request("http://local/v1", { method: "POST", headers: { "Content-Type": contentType }, body }));
    return { http: res.status, type: res.headers.get("content-type"), text: await res.text() };
  };

  test("malformed and oversized JSON are Bottle errors reported by upstream's error plugin", () => strictly(async () => {
    expect(await raw("{")).toEqual({ http: 500, type: "application/json", text: JSON.stringify({ error: "(400, 'Invalid JSON')" }) });
    expect(JSON.parse((await raw(new Uint8Array([0x7b, 0xff, 0x7d]))).text)).toEqual({ error: "(400, 'Invalid JSON')" });
    const big = JSON.stringify({ cmd: "sessions.list", padding: "o".repeat(110_000) });
    expect(await raw(big)).toMatchObject({ http: 500, text: JSON.stringify({ error: "(413, 'Request entity too large')" }) });
    const limit = JSON.stringify({ cmd: "sessions.list", p: "" });
    const fits = JSON.stringify({ cmd: "sessions.list", p: "o".repeat(102_400 - limit.length) });
    expect(fits.length).toBe(102_400);
    expect((await raw(fits)).http).toBe(200);
    // Non-JSON content types are not read at all: an empty command.
    expect(JSON.parse((await raw(big, "text/plain")).text).message).toBe("Error: Request parameter 'cmd' is mandatory.");
  }));

  test("falsy JSON is an empty command; other non-objects fail with an {error} body", () => strictly(async () => {
    for (const body of ["false", "null", "0", '""', "[]", "{}", ""]) {
      const r = await raw(body);
      expect(r.http).toBe(500);
      expect(JSON.parse(r.text)).toMatchObject({ status: "error", message: "Error: Request parameter 'cmd' is mandatory.", version: "3.5.2" });
    }
    for (const body of ["true", "5", '"abc"', '[{"cmd":"sessions.list"}]']) {
      expect(JSON.parse((await raw(body)).text)).toEqual({ error: "Request body must be a JSON object." });
    }
    // Bottle compares the media type exactly (lower-cased, not trimmed).
    expect(JSON.parse((await raw('{"cmd":"sessions.list"}', "Application/JSON; charset=utf-8")).text).status).toBe("ok");
    expect(JSON.parse((await raw('{"cmd":"sessions.list"}', "application/json ; x=y")).text).message).toBe("Error: Request parameter 'cmd' is mandatory.");
  }));

  test("routing errors list the route's methods as Bottle does", () => strictly(async () => {
    const health = await call("/health", { method: "POST" });
    expect(health).toMatchObject({ http: 405, body: { error: "Method not allowed.", status_code: 405 } });
    expect(health.headers.get("allow")).toBe("GET");
    expect(health.headers.get("content-type")).toBe("application/json");
    expect(health.headers.get("x-adapter")).toBe(`karakeep-flaresolverr/${adapterVersion}`);
  }));

  test("controller validation before any browser work", () => strictly(async () => {
    expect((await v1({ cmd: "sessions.list", maxTimeout: "x" })).body.message).toBe("Error: invalid literal for int() with base 10: 'x'");
    expect((await v1({ cmd: "request.post" })).body.message).toBe("Error: Request parameter 'postData' is mandatory in 'request.post' command.");
    expect((await v1({ cmd: "request.get", url: "http://x/", waitInSeconds: "1" })).body.message)
      .toBe("Error: Error solving the challenge. '>' not supported between instances of 'str' and 'int'");
  }));

  test("Prometheus counting follows upstream's exporter", () => strictly(async () => {
    const enabled = config.prometheusEnabled;
    config.prometheusEnabled = true;
    const count = (domain: string, result: string) =>
      Number(render().match(new RegExp(`^flaresolverr_request_total\\{domain="${domain}",result="${result}"\\} (\\S+)$`, "m"))?.[1] ?? 0);
    try {
      const before = { none: count("None", "error"), unknown: count("unknown", "error"), list: count("unknown", "unknown") };
      await v1({ cmd: "sessions.list" });
      await raw("cmd=sessions.list", "text/plain"); // upstream's exporter fails on a non-JSON body: not counted
      await raw("{"); // a Bottle error: not counted
      await v1({ cmd: "request.get", url: "bad_url" }); // urllib finds no host: the label is "None"
      expect(count("unknown", "unknown")).toBe(before.list + 1);
      expect(count("None", "error")).toBe(before.none + 1);
      expect(count("unknown", "error")).toBe(before.unknown);
    } finally {
      config.prometheusEnabled = enabled;
    }
  }));
});
