# LLM Gateway

An OpenAI-compatible API gateway. Clients send standard `POST /v1/chat/completions` requests; the gateway routes them to OpenAI and returns an OpenAI-format response.

## Architecture

```
Client -> FastAPI (app/routes/chat.py) -> ModelRouter -> Provider -> OpenAI API
```

- `app/schemas.py`: Pydantic request/response models.
- `app/model_router.py`: hard-coded model-to-provider routing.
- `app/providers/`: provider interface and OpenAI adapter.
- `app/errors.py`: OpenAI-style error responses.
- `app/config.py`: environment-based settings.

## Install

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

## Configure

Copy `.env.example` to `.env` and set `OPENAI_API_KEY`. The real key is read from the environment and must never be committed. `.env` is git-ignored.

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY` | OpenAI API key |
| `DEFAULT_MODEL` | Default model; defaults to `gpt-4o-mini` |
| `PROVIDER_TIMEOUT_SECONDS` | Provider request timeout; defaults to 60 seconds |

## Run

```bash
uvicorn app.main:app --reload --port 8000
```

Health check: `GET /health`.

## Chat completions

Send a standard `POST /v1/chat/completions` request with `model`, `messages`, and optional `temperature`, `max_tokens`, `top_p`, or `stop`. Set `stream: true` for server-sent events ending in `data: [DONE]`.

## Errors

Errors use the OpenAI-compatible shape `{"error":{"message","type","param","code"}}`. The gateway handles invalid requests, unsupported models, missing credentials, provider errors, timeouts, and unexpected server errors without exposing secrets or stack traces.

## Tests

```bash
pytest
```

Tests mock the OpenAI SDK client; no real API calls or credits are used.
