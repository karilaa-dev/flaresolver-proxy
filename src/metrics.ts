/**
 * Opt-in Prometheus exporter with upstream FlareSolverr's metric names, labels and buckets
 * (PROMETHEUS_ENABLED / PROMETHEUS_PORT). Only the two flaresolverr_* families are exported;
 * prometheus_client's default process_* and python_* collectors have no equivalent here.
 */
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
 * "Error…" → error, anything else → unknown. This service never sends either challenge message, so
 * successful renders count as "unknown".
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

export function render() {
  const out = [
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
