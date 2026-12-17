# LLM Gateway

An OpenAI-compatible multi-provider API gateway built with Express and TypeScript. Clients send standard `POST /v1/chat/completions` requests; the gateway routes them to OpenAI, Anthropic, or Ollama with configurable fallback chains, retries, timeouts, and per-provider circuit breaking.

## Architecture

```
Client -> Express (src/routes/chat.ts) -> ModelRouter + CircuitBreaker -> Providers (OpenAI | Anthropic | Ollama)
```

- `src/schemas.ts`: Zod request validation and OpenAI-compatible response types.
- `src/modelRouter.ts`: Model-to-provider routing, retry/timeout handling, and failover chain execution.
- `src/circuitBreaker.ts`: Per-provider circuit breaker (`closed` / `open` / `half_open`) to skip unhealthy providers.
- `src/providers/`: `Provider` interface plus `OpenAIProvider`, `AnthropicProvider`, and `OllamaProvider`.
- `src/errors.ts`: OpenAI-style error responses (`{"error":{"message","type","param","code"}}`).
- `src/config.ts`: Environment-based settings.

## Install & Run

```bash
npm install
cp .env.example .env
npm run dev
```

The server listens on `http://0.0.0.0:3000`.

## Endpoints

- `GET /health`: Health check (`{"status":"ok"}`).
- `GET /v1/providers`: Configured primary/fallback chain, supported models, and circuit breaker status.
- `POST /v1/chat/completions`: OpenAI-compatible chat completions (supports `stream: true` SSE ending in `data: [DONE]`). Response headers `X-Gateway-Provider` and `X-Gateway-Failover` indicate which provider served the request.

## Environment Variables

| Variable | Purpose | Default |
|---|---|---|
| `OPENAI_API_KEY` | OpenAI API key | — |
| `OPENAI_BASE_URL` | Optional OpenAI base URL override | OpenAI default |
| `ANTHROPIC_API_KEY` | Anthropic API key | — |
| `ANTHROPIC_BASE_URL` | Anthropic API base URL | `https://api.anthropic.com` |
| `OLLAMA_BASE_URL` | Ollama API base URL | `http://localhost:11434` |
| `DEFAULT_MODEL` | Default model when omitted | `gpt-4o-mini` |
| `PRIMARY_PROVIDER` | Optional primary provider override (`openai`, `anthropic`, `ollama`) | Routed by model |
| `FALLBACK_PROVIDERS` | Comma-separated fallback provider order | `anthropic,ollama` |
| `PROVIDER_TIMEOUT_SECONDS` | Per-request provider timeout | `60` |
| `PROVIDER_MAX_RETRIES` | Retries per provider before failover | `1` |
| `PROVIDER_RETRY_DELAY_MS` | Base retry backoff delay in ms | `200` |
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | Failures before opening circuit | `3` |
| `CIRCUIT_BREAKER_COOLDOWN_SECONDS` | Cooldown before half-open probe | `30` |

## Tests

```bash
npm test
```
