/**
 * Opt-in Prometheus exporter with upstream FlareSolverr's metric names, labels and buckets
 * (PROMETHEUS_ENABLED / PROMETHEUS_PORT). Alongside the two flaresolverr_* families it exports the
 * standard process_* metrics (as prometheus_client's process collector does) measured for this Bun
 * process; values the platform cannot report are omitted. There is no python_* equivalent.
 */
import { readdirSync, readFileSync } from "node:fs";
import { config } from "./config";
import { log } from "./log";

const buckets = [0, 10, 25, 50];

interface Counter { value: number; created: number }
interface Histogram { counts: number[]; sum: number; count: number; created: number }
const requests = new Map<string, Counter>();
const durations = new Map<string, Histogram>();

const label = (value: string) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
/** Python's float repr, as prometheus_client prints it ("1.0", "+Inf"). */
const float = (n: number) => (n === Infinity ? "+Inf" : Number.isInteger(n) ? n.toFixed(1) : String(n));
const now = () => Date.now() / 1000;

/**
 * Upstream's result mapping: "Challenge solved!" → solved, "Challenge not detected!" → not_detected,
 * "Error…" → error, anything else → unknown. Ordinary successful renders count as "unknown" by
 * default and as "not_detected" in strict mode.
 */
export function resultOf(message: string) {
  if (message === "Challenge solved!") return "solved";
  if (message === "Challenge not detected!") return "not_detected";
  if (message.startsWith("Error")) return "error";
  return "unknown";
}

export function hostname(url: unknown) {
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "") || undefined;
  } catch {
    return undefined;
  }
}

export function record(domain: string, message: string, seconds: number) {
  if (!config.prometheusEnabled) return;
  const result = resultOf(message);
  const key = JSON.stringify([domain, result]);
  const counter = requests.get(key) ?? { value: 0, created: now() };
  counter.value++;
  requests.set(key, counter);
  const h = durations.get(domain) ?? { counts: buckets.map(() => 0), sum: 0, count: 0, created: now() };
  buckets.forEach((le, i) => { if (seconds <= le) h.counts[i]++; });
  h.sum += seconds;
  h.count++;
  durations.set(domain, h);
}

/** Where process metrics come from; injectable so tests are deterministic. */
export interface ProcessSource {
  startTime(): number;
  cpu(): { user: number; system: number };
  rss(): number;
  /** Linux procfs reads; undefined when unavailable. */
  read(path: string): string | undefined;
  countFds(): number | undefined;
}

const procfs = process.platform === "linux";
export const localProcess: ProcessSource = {
  startTime: () => performance.timeOrigin / 1000,
  cpu: () => process.cpuUsage(),
  rss: () => process.memoryUsage().rss,
  read: (path) => { if (!procfs) return undefined; try { return readFileSync(path, "utf8"); } catch { return undefined; } },
  countFds: () => { if (!procfs) return undefined; try { return readdirSync("/proc/self/fd").length; } catch { return undefined; } },
};

const finite = (n: number | undefined) => (n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined);
const attempt = <T>(fn: () => T) => { try { return fn(); } catch { return undefined; } };

/** vsize is field 23 of /proc/self/stat; fields are counted after the parenthesised comm. */
export function virtualMemory(stat: string | undefined) {
  const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
  return finite(fields && fields.length > 20 ? Number(fields[20]) : undefined);
}

/** Soft "Max open files" limit from /proc/self/limits; "unlimited" is skipped. */
export function maxFds(limits: string | undefined) {
  const soft = limits?.match(/^Max open files\s+(\S+)/m)?.[1];
  return soft && /^\d+$/.test(soft) ? Number(soft) : undefined;
}

export function processMetrics(source: ProcessSource = localProcess) {
  const cpu = attempt(() => source.cpu());
  const families: [string, string, string, number | undefined][] = [
    ["process_virtual_memory_bytes", "gauge", "Virtual memory size in bytes.", attempt(() => virtualMemory(source.read("/proc/self/stat")))],
    ["process_resident_memory_bytes", "gauge", "Resident memory size in bytes.", finite(attempt(() => source.rss()))],
    ["process_start_time_seconds", "gauge", "Start time of the process since unix epoch in seconds.", finite(attempt(() => source.startTime()))],
    ["process_cpu_seconds_total", "counter", "Total user and system CPU time spent in seconds.",
      cpu ? finite((cpu.user + cpu.system) / 1e6) : undefined],
    ["process_open_fds", "gauge", "Number of open file descriptors.", finite(attempt(() => source.countFds()))],
    ["process_max_fds", "gauge", "Maximum number of open file descriptors.", attempt(() => maxFds(source.read("/proc/self/limits")))],
  ];
  return families.flatMap(([name, type, help, value]) =>
    value === undefined ? [] : [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${float(value)}`]);
}

export function render(source: ProcessSource = localProcess) {
  const out = [
    ...processMetrics(source),
    "# HELP flaresolverr_request_total Total requests with result",
    "# TYPE flaresolverr_request_total counter",
  ];
  const created: string[] = [];
  for (const [key, c] of requests) {
    const [domain, result] = JSON.parse(key) as [string, string];
    const labels = `domain="${label(domain)}",result="${label(result)}"`;
    out.push(`flaresolverr_request_total{${labels}} ${float(c.value)}`);
    created.push(`flaresolverr_request_created{${labels}} ${float(c.created)}`);
  }
  out.push("# HELP flaresolverr_request_created Total requests with result", "# TYPE flaresolverr_request_created gauge", ...created);
  out.push("# HELP flaresolverr_request_duration Request duration in seconds", "# TYPE flaresolverr_request_duration histogram");
  const durationCreated: string[] = [];
  for (const [domain, h] of durations) {
    const d = `domain="${label(domain)}"`;
    buckets.forEach((le, i) => out.push(`flaresolverr_request_duration_bucket{${d},le="${float(le)}"} ${float(h.counts[i])}`));
    out.push(`flaresolverr_request_duration_bucket{${d},le="+Inf"} ${float(h.count)}`);
    out.push(`flaresolverr_request_duration_count{${d}} ${float(h.count)}`);
    out.push(`flaresolverr_request_duration_sum{${d}} ${float(h.sum)}`);
    durationCreated.push(`flaresolverr_request_duration_created{${d}} ${float(h.created)}`);
  }
  out.push("# HELP flaresolverr_request_duration_created Request duration in seconds",
    "# TYPE flaresolverr_request_duration_created gauge", ...durationCreated);
  return out.join("\n") + "\n";
}

export function startMetricsServer() {
  if (!config.prometheusEnabled) return undefined;
  const server = Bun.serve({
    hostname: config.prometheusHost,
    port: config.prometheusPort,
    fetch: () => new Response(render(), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } }),
  });
  log.info(`Serving Prometheus exporter on http://${server.hostname}:${server.port}/metrics`);
  return server;
}
