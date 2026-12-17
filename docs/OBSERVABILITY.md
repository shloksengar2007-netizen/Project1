# Phase 4 — Observability

Prometheus metrics are exposed at `GET /metrics`; request and provider events are emitted as structured JSON logs. Request IDs are returned in `X-Request-Id`.

## Metrics
- `gateway_requests_total`: HTTP request count by method, route and status.
- `gateway_request_duration_seconds`: latency histogram.
- `gateway_errors_total`: HTTP responses with status >= 400.
- `gateway_tokens_total`: input/output tokens by provider and model.
- `gateway_request_cost_usd_total`: estimated USD cost by provider and model.

Usage/cost attribution uses provider-reported token usage. Costs are estimates and pricing must be kept current. The metrics endpoint is excluded from request counters. In-memory counters reset when the gateway restarts.

## Run locally
Start the gateway on port 3000, then run `docker compose -f docker-compose.monitoring.yml up -d`. Prometheus: http://localhost:9090. Grafana: http://localhost:3001 (local default admin/admin; change before exposing). Prometheus scrapes `host.docker.internal:3000/metrics`; adjust the target for other deployments.

Dashboard panels cover request rate, P95 latency, error ratio, estimated cost and token throughput. Alerts cover >5% errors, P95 latency >2s, and gateway unavailability.

## Tracing status
Structured provider-call span events and request IDs are emitted. A full OpenTelemetry SDK and OTLP exporter are not configured in this implementation; distributed tracing remains a follow-up enhancement.
