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
