"""OpenAI adapter built on the official OpenAI Python SDK."""
import logging
from typing import Any, AsyncIterator

import openai
from openai import AsyncOpenAI

from app.errors import GatewayError
from app.providers.base import Provider
from app.schemas import (
    ChatCompletionRequest,
    ChatCompletionResponse,
    Choice,
    ResponseMessage,
    Usage,
)

logger = logging.getLogger("gateway.openai")


def build_params(request: ChatCompletionRequest) -> dict[str, Any]:
    params: dict[str, Any] = {
        "model": request.model,
        "messages": [m.model_dump(exclude_none=True) for m in request.messages],
    }
    for field in ("temperature", "max_tokens", "top_p", "stop"):
        value = getattr(request, field)
        if value is not None:
            params[field] = value
    return params


def map_completion(raw: Any) -> ChatCompletionResponse:
    """Map an OpenAI SDK ChatCompletion into the gateway's response schema."""
    choices = [
        Choice(
            index=c.index,
            message=ResponseMessage(role=c.message.role, content=c.message.content),
            finish_reason=c.finish_reason,
        )
        for c in raw.choices
    ]
    usage = None
    if getattr(raw, "usage", None) is not None:
        usage = Usage(
            prompt_tokens=raw.usage.prompt_tokens,
            completion_tokens=raw.usage.completion_tokens,
            total_tokens=raw.usage.total_tokens,
        )
    return ChatCompletionResponse(
        id=raw.id, created=raw.created, model=raw.model, choices=choices, usage=usage
    )


def translate_error(exc: Exception) -> GatewayError | None:
    """Convert SDK errors to safe, OpenAI-style gateway errors.
    Returns None for unknown exceptions so they hit the global 500 handler."""
    if isinstance(exc, GatewayError):
        return exc
    if not isinstance(exc, openai.OpenAIError):
        return None

    logger.warning("OpenAI provider error: %s", type(exc).__name__)

    # Provider messages for auth errors can echo a masked key, so never forward them.
    if isinstance(exc, (openai.AuthenticationError, openai.PermissionDeniedError)):
        return GatewayError(
            "Authentication with the upstream provider failed. Check the gateway's API key.",
            status_code=502,
            error_type="api_error",
            code="provider_authentication_error",
        )
    if isinstance(exc, openai.RateLimitError):
        return GatewayError(
            "The upstream provider rate limit was reached. Please retry later.",
            status_code=429,
            error_type="rate_limit_error",
            code="provider_rate_limit",
        )
    if isinstance(exc, openai.APITimeoutError):
        return GatewayError(
            "The upstream provider timed out.",
            status_code=504,
            error_type="api_error",
            code="provider_timeout",
        )
    if isinstance(exc, openai.APIConnectionError):
        return GatewayError(
            "Could not connect to the upstream provider.",
            status_code=502,
            error_type="api_error",
            code="provider_connection_error",
        )
    if isinstance(exc, openai.BadRequestError):
        return GatewayError(
            f"The upstream provider rejected the request: {getattr(exc, 'message', 'bad request')}",
            status_code=400,
            error_type="invalid_request_error",
            code="provider_bad_request",
        )
    if isinstance(exc, openai.NotFoundError):
        return GatewayError(
            "The model is not available from the upstream provider.",
            status_code=404,
            error_type="invalid_request_error",
            code="model_not_found",
        )
    return GatewayError(
        "The upstream provider returned an error.",
        status_code=502,
        error_type="api_error",
        code="provider_api_error",
    )


class OpenAIProvider(Provider):
    name = "openai"

    def __init__(self, api_key: str | None = None, *, timeout: float = 60.0, client: Any = None):
        # `client` is injectable for tests; production builds the real SDK client.
        self._client = client or AsyncOpenAI(api_key=api_key, timeout=timeout)

    async def chat_completion(self, request: ChatCompletionRequest) -> ChatCompletionResponse:
        try:
            raw = await self._client.chat.completions.create(**build_params(request))
            return map_completion(raw)
        except Exception as exc:
            translated = translate_error(exc)
            if translated is None:
                raise
            raise translated from exc

    async def chat_completion_stream(
        self, request: ChatCompletionRequest
    ) -> AsyncIterator[dict[str, Any]]:
        try:
            stream = await self._client.chat.completions.create(
                **build_params(request), stream=True
            )
        except Exception as exc:
            translated = translate_error(exc)
            if translated is None:
                raise
            raise translated from exc

        async def chunks() -> AsyncIterator[dict[str, Any]]:
            try:
                async for chunk in stream:
                    yield chunk.model_dump(exclude_none=True)
            except Exception as exc:
                translated = translate_error(exc)
                if translated is None:
                    raise
                raise translated from exc

        return chunks()
