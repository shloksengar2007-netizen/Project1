import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";

type MetricLabels = Record<string, string>;
const requests = new Map<string, number>();
const errors = new Map<string, number>();
const tokens = new Map<string, number>();
const costs = new Map<string, number>();
const cacheEvents = new Map<string, number>();
const safetyEvents = new Map<string, number>();
const durations: number[] = [];
let activeProvider = "unknown";
let activeModel = "unknown";

const esc = (v: string) =>
  v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labels = (v: MetricLabels) =>
  Object.entries(v)
    .map(([k, x]) => `${k}="${esc(x)}"`)
    .join(",");
const add = (m: Map<string, number>, l: MetricLabels, n = 1) => {
  const k = labels(l);
  m.set(k, (m.get(k) ?? 0) + n);
};

function render(
  name: string,
  help: string,
  type: string,
  m: Map<string, number>,
) {
  const a = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
  for (const [l, v] of m) a.push(`${name}{${l}} ${v}`);
  return a.join("\n");
}

export function markProvider(provider: string, model: string) {
  activeProvider = provider;
  activeModel = model;
}

export function recordUsage(
  provider: string,
  model: string,
  input: number,
  output: number,
  cost: number,
) {
  add(tokens, { provider, model, direction: "input" }, Math.max(0, input));
  add(tokens, { provider, model, direction: "output" }, Math.max(0, output));
  add(costs, { provider, model }, Math.max(0, cost));
}

export function recordCacheEvent(outcome: string) {
  add(cacheEvents, { outcome });
}

export function recordSafetyEvent(outcome: string) {
  add(safetyEvents, { outcome });
}

export function recordProviderSpan(
  provider: string,
  model: string,
  status: string,
  duration: number,
) {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      event: "provider_call",
      provider,
      model,
      status,
      duration_seconds: Number(duration.toFixed(6)),
    }),
  );
}

export function metricsText() {
  const a = [
    render("gateway_requests_total", "Total HTTP requests", "counter", requests),
    render("gateway_errors_total", "Total failed HTTP requests", "counter", errors),
    render(
      "gateway_tokens_total",
      "Total input and output tokens",
      "counter",
      tokens,
    ),
    render(
      "gateway_request_cost_usd_total",
      "Estimated provider cost in USD",
      "counter",
      costs,
    ),
    render(
      "gateway_cache_events_total",
      "Prompt cache lookup outcomes",
      "counter",
      cacheEvents,
    ),
    render(
      "gateway_safety_events_total",
      "Prompt safety filter outcomes",
      "counter",
      safetyEvents,
    ),
    "# HELP gateway_request_duration_seconds HTTP request duration in seconds",
    "# TYPE gateway_request_duration_seconds histogram",
  ];
  const b = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
  for (const x of b) {
    a.push(
      `gateway_request_duration_seconds_bucket{le="${x}"} ${durations.filter((v) => v <= x).length}`,
    );
  }
  a.push(
    `gateway_request_duration_seconds_bucket{le="+Inf"} ${durations.length}`,
    `gateway_request_duration_seconds_sum ${durations.reduce((x, y) => x + y, 0)}`,
    `gateway_request_duration_seconds_count ${durations.length}`,
  );
  return a.join("\n") + "\n";
}

export function observabilityMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const id = (req.header("x-request-id") || crypto.randomUUID()).slice(0, 128);
  const start = Date.now();
  res.setHeader("X-Request-Id", id);
  res.once("finish", () => {
    if (req.path === "/metrics") return;
    const seconds = (Date.now() - start) / 1000;
    const route = req.route?.path ? String(req.route.path) : req.path;
    const l = { method: req.method, route, status: String(res.statusCode) };
    add(requests, l);
    if (res.statusCode >= 400) add(errors, l);
    durations.push(seconds);
    if (durations.length > 10000) durations.shift();
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level:
          res.statusCode >= 500
            ? "error"
            : res.statusCode >= 400
              ? "warn"
              : "info",
        event: "http_request",
        request_id: id,
        method: req.method,
        endpoint: route,
        status: res.statusCode,
        duration_seconds: Number(seconds.toFixed(6)),
        provider: activeProvider,
        model: activeModel,
      }),
    );
  });
  next();
}
