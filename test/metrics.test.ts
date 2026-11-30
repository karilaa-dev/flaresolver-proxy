import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { config } from "../src/config";
import { localProcess, maxFds, metricsResponse, negotiate, processMetrics, record, render, type ProcessSource, virtualMemory } from "../src/metrics";

const stat = "4242 (bun (worker) x) S 1 4242 4242 0 -1 4194560 100 0 0 0 7 3 0 0 20 0 9 0 12345 734003200 5000";
const limits = [
  "Limit                     Soft Limit           Hard Limit           Units     ",
  "Max processes             63000                63000                processes ",
  "Max open files            1024                 524288               files     ",
].join("\n");

const fake = (over: Partial<ProcessSource> = {}): ProcessSource => ({
  startTime: () => 1700000000.25,
  cpu: () => ({ user: 1_500_000, system: 250_000 }),
  rss: () => 52428800,
  read: (path) => ({ "/proc/self/stat": stat, "/proc/self/limits": limits })[path],
  countFds: () => 17,
  ...over,
});

describe("process metrics", () => {
  test("parses procfs fields", () => {
    expect(virtualMemory(stat)).toBe(734003200);
    expect(virtualMemory("1 (x) S 2")).toBeUndefined();
    expect(virtualMemory(undefined)).toBeUndefined();
    expect(maxFds(limits)).toBe(1024);
    expect(maxFds("Max open files            unlimited            unlimited            files")).toBeUndefined();
    expect(maxFds(undefined)).toBeUndefined();
  });

  test("exports standard process_* families from the source", () => {
    expect(processMetrics(fake())).toEqual([
      "# HELP process_virtual_memory_bytes Virtual memory size in bytes.",
      "# TYPE process_virtual_memory_bytes gauge",
      "process_virtual_memory_bytes 7.340032e+08",
      "# HELP process_resident_memory_bytes Resident memory size in bytes.",
      "# TYPE process_resident_memory_bytes gauge",
      "process_resident_memory_bytes 5.24288e+07",
      "# HELP process_start_time_seconds Start time of the process since unix epoch in seconds.",
      "# TYPE process_start_time_seconds gauge",
      "process_start_time_seconds 1.70000000025e+09",
      "# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds.",
      "# TYPE process_cpu_seconds_total counter",
      "process_cpu_seconds_total 1.75",
      "# HELP process_open_fds Number of open file descriptors.",
      "# TYPE process_open_fds gauge",
      "process_open_fds 17.0",
      "# HELP process_max_fds Maximum number of open file descriptors.",
      "# TYPE process_max_fds gauge",
      "process_max_fds 1024.0",
    ]);
  });

  test("skips values the platform cannot report", () => {
    const text = processMetrics(fake({
      read: () => undefined,
      countFds: () => undefined,
      rss: () => { throw new Error("unsupported"); },
      startTime: () => NaN,
    })).join("\n");
    expect(text).toContain("process_cpu_seconds_total 1.75");
    for (const name of ["virtual_memory_bytes", "resident_memory_bytes", "start_time_seconds", "open_fds", "max_fds"])
      expect(text).not.toContain(`process_${name}`);
  });

  test("render keeps flaresolverr_* families and adds no python_* or fake results", () => {
    const text = render(fake());
    expect(text.indexOf("process_cpu_seconds_total")).toBeLessThan(text.indexOf("flaresolverr_request_total"));
    expect(text).toContain("# TYPE flaresolverr_request_total counter");
    expect(text).toContain("# TYPE flaresolverr_request_duration histogram");
    expect(text).not.toContain("python_");
    expect(text).not.toContain('result="solved"');
    expect(text.endsWith("\n")).toBe(true);
  });

  test("local source measures this process", () => {
    const text = render(localProcess);
    const value = (name: string) => Number(text.match(new RegExp(`^${name} (\\S+)$`, "m"))?.[1]);
    const start = value("process_start_time_seconds");
    expect(start).toBeGreaterThan(Date.now() / 1000 - process.uptime() - 5);
    expect(start).toBeLessThanOrEqual(Date.now() / 1000);
    expect(value("process_cpu_seconds_total")).toBeGreaterThan(0);
    expect(value("process_resident_memory_bytes")).toBeGreaterThan(0);
    if (process.platform === "linux") {
      expect(value("process_virtual_memory_bytes")).toBeGreaterThanOrEqual(value("process_resident_memory_bytes"));
      expect(value("process_open_fds")).toBeGreaterThan(0);
      if (text.includes("process_max_fds ")) expect(value("process_max_fds")).toBeGreaterThanOrEqual(value("process_open_fds"));
    }
  });
});

describe("exposition like prometheus_client", () => {
  test("content negotiation follows choose_encoder", () => {
    const plain = "text/plain; version=0.0.4; charset=utf-8";
    expect(negotiate(null)).toEqual({ format: "text", contentType: plain });
    expect(negotiate("*/*")).toEqual({ format: "text", contentType: plain });
    expect(negotiate("application/openmetrics-text")).toEqual({ format: "openmetrics", contentType: "application/openmetrics-text; version=1.0.0; charset=utf-8" });
    expect(negotiate("application/openmetrics-text;version=1.0.0")).toEqual({
      format: "openmetrics", contentType: "application/openmetrics-text; version=1.0.0; charset=utf-8; escaping=underscores",
    });
    expect(negotiate("application/openmetrics-text;version=0.0.1")).toEqual({ format: "text", contentType: plain });
    expect(negotiate("application/openmetrics-text;version=1.0")).toEqual({ format: "text", contentType: plain });
    expect(negotiate("text/plain;version=1.0.0;escaping=dots").contentType).toBe("text/plain; version=1.0.0; charset=utf-8; escaping=dots");
    expect(negotiate("text/plain;version=0.0.4")).toEqual({ format: "text", contentType: plain });
    // Prometheus' own scrape header: OpenMetrics wins as the first acceptable range.
    expect(negotiate("application/openmetrics-text;version=1.0.0,application/openmetrics-text;version=0.0.1;q=0.75,text/plain;version=0.0.4;q=0.5,*/*;q=0.1").format)
      .toBe("openmetrics");
  });

  test("OpenMetrics keeps samples together per family and ends with # EOF; text moves _created to gauges", () => {
    const enabled = config.prometheusEnabled;
    config.prometheusEnabled = true;
    try {
      record("om.test", "Challenge not detected!", 4.568);
      const om = render(fake(), "openmetrics");
      expect(om.endsWith("# EOF\n")).toBe(true);
      expect(om).toContain("# HELP process_cpu_seconds Total user and system CPU time spent in seconds.\n# TYPE process_cpu_seconds counter\nprocess_cpu_seconds_total 1.75\n");
      expect(om).toMatch(/# TYPE flaresolverr_request counter\n(.|\n)*flaresolverr_request_total\{domain="om.test",result="not_detected"\} 1.0\nflaresolverr_request_created\{domain="om.test",result="not_detected"\} \d\.\d+e\+09\n/);
      expect(om).toMatch(/flaresolverr_request_duration_sum\{domain="om.test"\} 4.568\nflaresolverr_request_duration_created\{domain="om.test"\} \d\.\d+e\+09\n/);
      const text = render(fake());
      expect(text).not.toContain("# EOF");
      expect(text).toContain("# TYPE flaresolverr_request_created gauge");
      expect(text).toContain('flaresolverr_request_duration_bucket{domain="om.test",le="10.0"} 1.0');
    } finally {
      config.prometheusEnabled = enabled;
    }
  });

  test("a family without samples has no _created gauge, as prometheus_client", () => {
    const text = render(fake(), "text", ["process_open_fds"]);
    expect(text).toBe("# HELP process_open_fds Number of open file descriptors.\n# TYPE process_open_fds gauge\nprocess_open_fds 17.0\n");
    expect(render(fake(), "openmetrics", ["nothing_here"])).toBe("# EOF\n");
  });

  test("the exporter's methods, favicon, gzip and name[] filter", async () => {
    const at = (path: string, init?: RequestInit) => metricsResponse(new Request(`http://local${path}`, init), fake());
    const post = at("/metrics", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("OPTIONS,GET");
    expect(await post.text()).toBe("# HTTP 405 Method Not Allowed: POST; use OPTIONS or GET\n");
    expect(at("/metrics", { method: "HEAD" }).status).toBe(405);
    const options = at("/metrics", { method: "OPTIONS" });
    expect([options.status, options.headers.get("allow"), await options.text()]).toEqual([200, "OPTIONS,GET", ""]);
    expect(await at("/favicon.ico").text()).toBe("");
    const any = at("/anything", { headers: { accept: "application/openmetrics-text" } });
    expect(any.headers.get("content-type")).toBe("application/openmetrics-text; version=1.0.0; charset=utf-8");
    const zipped = at("/metrics?name[]=process_max_fds", { headers: { "accept-encoding": "deflate, gzip;q=1.0" } });
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await zipped.arrayBuffer())).toString()).toBe(
      "# HELP process_max_fds Maximum number of open file descriptors.\n# TYPE process_max_fds gauge\nprocess_max_fds 1024.0\n");
  });
});
