/**
 * Opt-in Prometheus exporter with upstream FlareSolverr's metric names, labels and buckets
 * (PROMETHEUS_ENABLED / PROMETHEUS_PORT), served the way prometheus_client serves them: content
 * negotiation between the Prometheus text format and OpenMetrics, gzip, `name[]` filtering, its method
 * handling and number formatting. Alongside the two flaresolverr_* families it exports the standard
 * process_* metrics (as prometheus_client's process collector does) measured for this Bun process;
 * values the platform cannot report are omitted. Python's own python_info and python_gc_* have no
 * equivalent here.
 */
import { readdirSync, readFileSync } from "node:fs";
import { config } from "./config";
import { log } from "./log";
import { floatToGoString } from "./python";

const buckets = [0, 10, 25, 50];

interface Counter { value: number; created: number }
interface Histogram { counts: number[]; sum: number; count: number; created: number }
const requests = new Map<string, Counter>();
const durations = new Map<string, Histogram>();

const label = (value: string) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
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

/** A metric family as prometheus_client's collectors yield it: OpenMetrics names, ordered samples. */
interface Sample { name: string; labels: Array<[string, string]>; value: number }
interface Family { name: string; type: "gauge" | "counter" | "histogram"; help: string; samples: Sample[] }

function processFamilies(source: ProcessSource): Family[] {
  const cpu = attempt(() => source.cpu());
  const families: Array<[string, Family["type"], string, number | undefined]> = [
    ["process_virtual_memory_bytes", "gauge", "Virtual memory size in bytes.", attempt(() => virtualMemory(source.read("/proc/self/stat")))],
    ["process_resident_memory_bytes", "gauge", "Resident memory size in bytes.", finite(attempt(() => source.rss()))],
    ["process_start_time_seconds", "gauge", "Start time of the process since unix epoch in seconds.", finite(attempt(() => source.startTime()))],
    ["process_cpu_seconds", "counter", "Total user and system CPU time spent in seconds.",
      cpu ? finite((cpu.user + cpu.system) / 1e6) : undefined],
    ["process_open_fds", "gauge", "Number of open file descriptors.", finite(attempt(() => source.countFds()))],
    ["process_max_fds", "gauge", "Maximum number of open file descriptors.", attempt(() => maxFds(source.read("/proc/self/limits")))],
  ];
  return families.flatMap(([name, type, help, value]) => value === undefined ? [] : [{
    name, type, help, samples: [{ name: type === "counter" ? `${name}_total` : name, labels: [], value }],
  }]);
}

function families(source: ProcessSource): Family[] {
  const counter: Family = { name: "flaresolverr_request", type: "counter", help: "Total requests with result", samples: [] };
  for (const [key, c] of requests) {
    const [domain, result] = JSON.parse(key) as [string, string];
    const labels: Array<[string, string]> = [["domain", domain], ["result", result]];
    counter.samples.push({ name: "flaresolverr_request_total", labels, value: c.value });
    counter.samples.push({ name: "flaresolverr_request_created", labels, value: c.created });
  }
  const histogram: Family = { name: "flaresolverr_request_duration", type: "histogram", help: "Request duration in seconds", samples: [] };
  for (const [domain, h] of durations) {
    const d: [string, string] = ["domain", domain];
    buckets.forEach((le, i) => histogram.samples.push({ name: `${histogram.name}_bucket`, labels: [d, ["le", floatToGoString(le)]], value: h.counts[i] }));
    histogram.samples.push(
      { name: `${histogram.name}_bucket`, labels: [d, ["le", "+Inf"]], value: h.count },
      { name: `${histogram.name}_count`, labels: [d], value: h.count },
      { name: `${histogram.name}_sum`, labels: [d], value: h.sum },
      { name: `${histogram.name}_created`, labels: [d], value: h.created },
    );
  }
  return [...processFamilies(source), counter, histogram];
}

const line = (s: Sample) =>
  `${s.name}${s.labels.length ? `{${s.labels.map(([k, v]) => `${k}="${label(v)}"`).join(",")}}` : ""} ${floatToGoString(s.value)}\n`;
const help = (text: string) => text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");

/** prometheus_client's text format 0.0.4: counters gain `_total`, `_created` samples move to gauges. */
function text(all: Family[]) {
  let out = "";
  for (const family of all) {
    const name = family.type === "counter" ? `${family.name}_total` : family.name;
    out += `# HELP ${name} ${help(family.help)}\n# TYPE ${name} ${family.type}\n`;
    const created: string[] = [];
    for (const s of family.samples) {
      if (s.name === `${family.name}_created`) created.push(line(s));
      else out += line(s);
    }
    if (created.length) {
      out += `# HELP ${family.name}_created ${help(family.help)}\n# TYPE ${family.name}_created gauge\n${created.join("")}`;
    }
  }
  return out;
}

/** prometheus_client's OpenMetrics 1.0.0 exposition. */
function openMetrics(all: Family[]) {
  let out = "";
  for (const family of all) {
    out += `# HELP ${family.name} ${help(family.help)}\n# TYPE ${family.name} ${family.type}\n`;
    for (const s of family.samples) out += line(s);
  }
  return `${out}# EOF\n`;
}

/** `name[]` query filtering: only the named samples, in families that still have any. */
function restrict(all: Family[], names: string[] | undefined) {
  if (!names?.length) return all;
  const wanted = new Set(names);
  return all.flatMap(f => {
    const samples = f.samples.filter(s => wanted.has(s.name));
    return samples.length ? [{ ...f, samples }] : [];
  });
}

export function render(source: ProcessSource = localProcess, format: "text" | "openmetrics" = "text", names?: string[]) {
  const all = restrict(families(source), names);
  return format === "openmetrics" ? openMetrics(all) : text(all);
}

/** Backwards-compatible: the process_* lines of the text format. */
export function processMetrics(source: ProcessSource = localProcess) {
  return text(processFamilies(source)).trimEnd().split("\n").filter(Boolean);
}

/** Python's tuple comparison `parse_version(version) >= (1, 0, 0)` ("1.0" is below it, "1.0.0.1" above). */
const versionAtLeast1 = (version: string) => {
  const parts = version.split(".").map(p => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (parts.some(Number.isNaN)) return false;
  const floor = [1, 0, 0];
  for (let i = 0; i < Math.min(parts.length, floor.length); i++) if (parts[i] !== floor[i]) return parts[i] > floor[i];
  return parts.length >= floor.length;
};
const param = (tokens: string[], key: string) => {
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq >= 0 && tok.slice(0, eq).trim() === key) return tok.slice(eq + 1);
  }
  return "";
};
const escapings = new Set(["allow-utf-8", "underscores", "dots", "values"]);

/** prometheus_client's choose_encoder: the first acceptable media range wins; otherwise text 0.0.4. */
export function negotiate(accept: string | null): { format: "text" | "openmetrics"; contentType: string } {
  for (const accepted of (accept ?? "").split(",")) {
    const tokens = accepted.split(";");
    const media = tokens[0].trim();
    if (media !== "application/openmetrics-text" && media !== "text/plain") continue;
    const version = param(tokens, "version");
    const requested = param(tokens, "escaping");
    const escaping = escapings.has(requested) ? requested : "underscores";
    if (media === "application/openmetrics-text") {
      if (!version) return { format: "openmetrics", contentType: "application/openmetrics-text; version=1.0.0; charset=utf-8" };
      if (versionAtLeast1(version)) {
        return { format: "openmetrics", contentType: `application/openmetrics-text; version=${version}; charset=utf-8; escaping=${escaping}` };
      }
    } else if (version && versionAtLeast1(version)) {
      return { format: "text", contentType: `text/plain; version=1.0.0; charset=utf-8; escaping=${escaping}` };
    }
  }
  return { format: "text", contentType: "text/plain; version=0.0.4; charset=utf-8" };
}

/** One exporter request, as prometheus_client's WSGI app answers it. */
export function metricsResponse(req: Request, source: ProcessSource = localProcess) {
  if (req.method === "OPTIONS") return new Response(new Uint8Array(), { headers: { Allow: "OPTIONS,GET" } });
  if (req.method !== "GET") {
    return new Response(new TextEncoder().encode(`# HTTP 405 Method Not Allowed: ${req.method}; use OPTIONS or GET\n`), {
      status: 405, headers: { Allow: "OPTIONS,GET" },
    });
  }
  const url = new URL(req.url);
  if (url.pathname === "/favicon.ico") return new Response(new Uint8Array());
  const { format, contentType } = negotiate(req.headers.get("accept"));
  let body: Uint8Array<ArrayBuffer> = new TextEncoder().encode(render(source, format, url.searchParams.getAll("name[]")));
  const headers: Record<string, string> = { "Content-Type": contentType };
  const gzip = (req.headers.get("accept-encoding") ?? "").split(",").some(e => e.split(";")[0].trim().toLowerCase() === "gzip");
  if (gzip) {
    body = Bun.gzipSync(body);
    headers["Content-Encoding"] = "gzip";
  }
  return new Response(body, { headers });
}

export function startMetricsServer() {
  if (!config.prometheusEnabled) return undefined;
  const server = Bun.serve({ hostname: config.prometheusHost, port: config.prometheusPort, fetch: req => metricsResponse(req) });
  log.info(`Serving Prometheus exporter on http://${server.hostname}:${server.port}/metrics`);
  return server;
}
