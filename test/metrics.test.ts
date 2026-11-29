import { describe, expect, test } from "bun:test";
import { localProcess, maxFds, processMetrics, render, type ProcessSource, virtualMemory } from "../src/metrics";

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
      "process_virtual_memory_bytes 734003200.0",
      "# HELP process_resident_memory_bytes Resident memory size in bytes.",
      "# TYPE process_resident_memory_bytes gauge",
      "process_resident_memory_bytes 52428800.0",
      "# HELP process_start_time_seconds Start time of the process since unix epoch in seconds.",
      "# TYPE process_start_time_seconds gauge",
      "process_start_time_seconds 1700000000.25",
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
