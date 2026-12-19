# LLM Gateway

An OpenAI-compatible multi-provider API gateway built with TypeScript and Express. It authenticates teams, enforces per-team limits, routes requests across OpenAI, Anthropic and Ollama, and can fail over between providers.

## Quick start (Docker)

1. Clone the repository and copy the example environment:
   ```bash
   cp .env.example .env
   ```
2. Add your provider key(s) to `.env` (at least `OPENAI_API_KEY` for the default route). Set a strong `ADMIN_API_KEY` and `GRAFANA_PASSWORD`.
3. Start the full stack:
   ```bash
   docker compose up --build -d
   ```
4. Send a request:
   ```bash
   curl http://localhost:3000/v1/chat/completions \
     -H "Authorization: Bearer YOUR_TEAM_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello from my app"}]}'
   ```

No demo team credentials are enabled by default. Create a team after startup using the admin secret:

```bash
curl -X POST http://localhost:3000/admin/teams \
  -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"id":"team-one","name":"Team One","apiKey":"generate-a-long-random-team-key","rpmLimit":60,"monthlyBudgetUsd":50,"dailyTokenLimit":500000}'
```

Use the exact team API key you supplied in your client. Keep `.env` private and never commit it.

Services: Gateway `http://localhost:3000`; Prometheus `http://localhost:9090`; Grafana `http://localhost:3001`. Redis is internal to the Compose network. Grafana defaults to `admin` plus the configured `GRAFANA_PASSWORD`.

## Run without Docker

Requires Node.js 22+ and Redis 7+ for shared rate limiting.
```bash
npm install
cp .env.example .env
npm run dev
```
Set `REDIS_URL=redis://localhost:6379`. If REDIS_URL is omitted, rate limits use an in-memory token bucket and are not shared between processes.

## Example client

JavaScript using the official OpenAI SDK:
```ts
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.GATEWAY_API_KEY,
  baseURL: "http://localhost:3000/v1",
});

const completion = await client.chat.completions.create({
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Summarize our release notes." }],
});
console.log(completion.choices[0]?.message.content);
```

Python:
```python
from openai import OpenAI

client = OpenAI(api_key="YOUR_TEAM_API_KEY", base_url="http://localhost:3000/v1")
response = client.chat.completions.create(
    model="gpt-4o-mini",
    messages=[{"role": "user", "content": "Hello"}],
)
print(response.choices[0].message.content)
```

## API

- `GET /health`: health check.
- `GET /v1/models`: OpenAI-style model list, including configured fallback chains and dynamic tiers (`auto`, `cheap`, `smart`).
- `GET /v1/providers`: provider and circuit-breaker status.
- `POST /v1/chat/completions`: OpenAI-compatible chat completion; supports SSE streaming, exact/semantic caching (`X-Gateway-Cache`), prompt safety filters (`X-Gateway-Safety`), and dynamic cheap/smart routing (`X-Gateway-Routing-Tier`).
- `GET /metrics`: Prometheus metrics.
- `GET /admin`: Web Admin Console UI for teams, budgets, fallback order, cost reports, and test requests.
- `GET /admin/teams`, `POST /admin/teams`, `PATCH /admin/teams/:id`: protected team management and budget/rate-limit status.
- `GET /admin/reports/cost`: protected JSON or CSV (`?format=csv`) cost attribution and savings report.
- `GET /admin/cache`, `POST /admin/cache/clear`, `GET /admin/config`, `PATCH /admin/config`: protected cache and runtime routing/safety controls.

Errors use a stable OpenAI-compatible envelope:
```json
{
  "error": {
    "message": "Human-readable explanation",
    "type": "rate_limit_error",
    "param": null,
    "code": "rate_limit_exceeded"
  }
}
```
Clients should branch on `error.code`, not message text. Codes include `invalid_api_key`, `invalid_request_body`, `model_not_found`, `rate_limit_exceeded`, `budget_exhausted`, `provider_timeout`, `provider_connection_error`, `provider_rate_limit`, `provider_api_error`, and `internal_error`. HTTP status and `Retry-After` remain authoritative for retry behavior.

## Configuration

- `config/gateway.yaml`: model routes, provider priorities, timeouts, retry and circuit-breaker settings.
- `config/teams.yaml`: team key hashes, RPM limits, monthly budgets and daily token limits.
- `GATEWAY_TEAMS_JSON`: optional JSON array of team definitions. It is merged over YAML by team ID and is useful on hosts with ephemeral filesystems. Use `api_key_hash` (SHA-256 hex), not a plaintext key. Example:
  ```json
  [{"id":"team-one","name":"Team One","api_key_hash":"<64-character-sha256-hex>","rpm_limit":60,"monthly_budget_usd":50,"daily_token_limit":500000,"enabled":true}]
  ```
- `.env`: provider secrets and deployment overrides. Environment values take precedence over YAML.
- `REDIS_URL`: enables a shared Redis-backed token bucket across gateway replicas; without it, an in-memory limiter is used.
- `AUTH_ENABLED=false`: local-only switch to disable team authentication. Do not use in production.

To create a SHA-256 key hash:
```bash
node -e "console.log(require('crypto').createHash('sha256').update('your-team-key').digest('hex'))"
```

## Development and tests

```bash
npm install
npm test
npm run build
```

The gateway test suite covers request validation, routing, model discovery, provider fallback/circuit breaking, authentication, rate limits and budgets. Docker Compose starts the gateway, Redis, Prometheus and Grafana together.

## Production notes\n\n- Cache entries are isolated by authenticated team ID; anonymous requests share only the anonymous cache namespace.\n- The default team configuration is empty. Provision team credentials through the protected admin API or secure environment configuration.\n- Redis shares rate-limit state when configured. Team definitions can be supplied through GATEWAY_TEAMS_JSON so they survive service restarts without a paid database. Budget and cost-report ledgers are still process-memory based and reset on restart; they are estimates, not durable financial records. Render's free Key Value has persistence disabled in this deployment, so its rate-limit state can also reset after a restart. This free setup is suitable for a demo, not durable production accounting.\n- Keep `/metrics`, Prometheus, Grafana, and admin endpoints private or behind trusted network access.\n\n## Observability

Request IDs are returned in `X-Request-Id`. Prometheus metrics are available at `/metrics`; Grafana provisions the gateway dashboard and Prometheus datasource automatically. Estimated cost metrics are estimates, not billing records. Change default credentials before exposing monitoring endpoints.
