# LLM Gateway

An OpenAI-compatible multi-provider API gateway built with Express and TypeScript. Clients send standard `POST /v1/chat/completions` requests; the gateway authenticates teams, enforces token-bucket rate limits and budgets, routes requests to OpenAI, Anthropic, or Ollama with fallback chains and circuit breaking, and returns OpenAI-format responses.

## Architecture

```
Client -> Auth + Rate Limit + Budget -> Express (src/routes/chat.ts) -> ModelRouter + CircuitBreaker -> Providers (OpenAI | Anthropic | Ollama)
```

- `config/gateway.yaml`: Model aliases, provider priorities, timeouts, retries, and circuit-breaker thresholds.
- `config/teams.yaml`: Per-team SHA-256 API key hashes, RPM limits, monthly USD budgets, and daily token limits.
- `src/auth/apiKeys.ts`: Bearer token authentication for team keys and admin endpoints.
- `src/limits/rateLimiter.ts`: Per-team token-bucket RPM rate limiter returning `429` with `Retry-After`.
- `src/limits/budget.ts`: Per-team monthly USD spend and daily token budget enforcement (`429 budget_exhausted`).
- `src/modelRouter.ts`: Model-to-provider routing, retry/timeout handling, and failover chain execution.
- `src/circuitBreaker.ts`: Per-provider circuit breaker (`closed` / `open` / `half_open`) to skip unhealthy providers.
- `src/providers/`: `Provider` interface plus `OpenAIProvider`, `AnthropicProvider`, and `OllamaProvider`.
- `src/errors.ts`: OpenAI-style error responses (`{"error":{"message","type","param","code"}}`).

## Install & Run

```bash
npm install
cp .env.example .env
npm run dev
```

The server listens on `http://0.0.0.0:3000`.

## Endpoints

- `GET /health`: Health check (`{"status":"ok"}`).
- `GET /v1/models`: Available model aliases and their fallback chains.
- `GET /v1/providers`: Configured primary/fallback chain and circuit breaker states.
- `GET /admin/teams`: Protected (`Authorization: Bearer <ADMIN_API_KEY>`) view of team budgets and rate limits.
- `POST /v1/chat/completions`: OpenAI-compatible chat completions (protected by `Authorization: Bearer <team_api_key>`; supports `stream: true` SSE).

## Dev Team Keys (`config/teams.yaml`)

- `team-alpha`: `gw-alpha-dev-key` (60 RPM, $50/month, 500k tokens/day)
- `team-beta`: `gw-beta-dev-key` (20 RPM, $10/month, 100k tokens/day)

Set `AUTH_ENABLED=false` only if you want to temporarily disable team Bearer auth locally.

## Tests

```bash
npm test
```


## Phase 4 — Observability

The gateway exposes Prometheus metrics at `GET /metrics` and writes structured JSON request/provider logs. Request IDs are returned in `X-Request-Id`.

### Metrics
- `gateway_requests_total`: HTTP request count by method, route and status.
- `gateway_request_duration_seconds`: request latency histogram.
- `gateway_errors_total`: HTTP errors (status >= 400).
- `gateway_tokens_total`: input/output tokens by provider and model.
- `gateway_request_cost_usd_total`: estimated cost by provider and model.

Usage and cost are attributed from provider response usage. Cost is an estimate; keep pricing assumptions current. The metrics endpoint is excluded from its own request counters.

### Local monitoring
Start the gateway on port 3000, then run:
```bash
docker compose -f docker-compose.monitoring.yml up -d
```
Prometheus: http://localhost:9090  
Grafana: http://localhost:3001 (local default admin/admin; change before exposing).

Prometheus scrapes `host.docker.internal:3000/metrics`. Update `monitoring/prometheus/prometheus.yml` if your gateway runs elsewhere. Grafana dashboard and Prometheus datasource are provisioned from `monitoring/grafana/`.

### Alerts
Rules in `monitoring/prometheus/alerts.yml` alert on error ratio above 5%, P95 latency above 2 seconds, and an unavailable scrape target.

### Tracing limitation
Structured provider-call span events and request IDs are included. A full OpenTelemetry SDK/OTLP exporter is not yet configured; do not treat these logs as distributed traces.
