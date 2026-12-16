"""Hard-coded model -> provider routing, kept separate from the HTTP layer."""
from functools import lru_cache
from typing import Callable

from app.config import get_settings
from app.errors import GatewayError
from app.providers import OpenAIProvider, Provider

# Add new models / providers here (e.g. "claude-...": "anthropic", "llama3": "ollama").
MODEL_ROUTES: dict[str, str] = {
    "gpt-4o": "openai",
    "gpt-4o-mini": "openai",
}


def _build_openai() -> Provider:
    settings = get_settings()
    if not settings.openai_api_key:
        raise GatewayError(
            "The gateway has no OpenAI API key configured. Set OPENAI_API_KEY on the server.",
            status_code=500,
            error_type="server_error",
            code="missing_api_key",
        )
    return OpenAIProvider(settings.openai_api_key, timeout=settings.provider_timeout)


DEFAULT_FACTORIES: dict[str, Callable[[], Provider]] = {"openai": _build_openai}


class ModelRouter:
    def __init__(
        self,
        routes: dict[str, str] | None = None,
        provider_factories: dict[str, Callable[[], Provider]] | None = None,
    ):
        self._routes = routes if routes is not None else MODEL_ROUTES
        self._factories = provider_factories if provider_factories is not None else DEFAULT_FACTORIES
        self._providers: dict[str, Provider] = {}

    def provider_name_for(self, model: str) -> str:
        try:
            return self._routes[model]
        except KeyError:
            supported = ", ".join(sorted(self._routes))
            raise GatewayError(
                f"The model '{model}' is not supported by this gateway. Supported models: {supported}.",
                status_code=404,
                error_type="invalid_request_error",
                code="model_not_found",
                param="model",
            ) from None

    def resolve(self, model: str) -> Provider:
        name = self.provider_name_for(model)  # unsupported model is reported before key checks
        if name not in self._providers:
            self._providers[name] = self._factories[name]()
        return self._providers[name]


@lru_cache(maxsize=1)
def get_model_router() -> ModelRouter:
    return ModelRouter()
