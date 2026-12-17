# Phase 5 — Polish and production readiness

## Included
- Stable OpenAI-compatible error envelope with machine-readable `error.code`; callers should not parse message text.
- `GET /v1/models` lists supported model IDs and their fallback chains.
- Redis-backed token-bucket rate limiting when `REDIS_URL` is configured; memory fallback for local development.
- Docker image and one Compose stack for gateway, Redis, Prometheus and Grafana.
- JavaScript and Python client examples and a clone-to-request quick start.
- Existing gateway tests exercise routing, provider fallback, authentication, rate limiting and budget enforcement.

## Start
Copy `.env.example` to `.env`, set `OPENAI_API_KEY`, `ADMIN_API_KEY` and `GRAFANA_PASSWORD`, then run `docker compose up --build -d`.

The included team API key is a development credential only. Replace it and its SHA-256 hash before any shared deployment.
