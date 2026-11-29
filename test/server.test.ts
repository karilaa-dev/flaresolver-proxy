/** HTTP envelope tests that never reach Chrome. */
import { describe, expect, test } from "bun:test";
import { adapterVersion, compatVersion, config } from "../src/config";
import { isCloudflareChallenge } from "../src/browser";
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

  test("Turnstile solving is refused explicitly", async () => {
    const { http, body } = await v1({ cmd: "request.get", url: "https://x", tabs_till_verify: 2 });
    expect(http).toBe(500);
    expect(body.message).toContain("does not do");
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
      await v1({ cmd: "request.get", url: "https://metrics.test/", tabs_till_verify: 1 });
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
