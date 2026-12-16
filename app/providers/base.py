"""Provider adapter interface. Add Anthropic/Ollama by subclassing Provider."""
from abc import ABC, abstractmethod
from typing import Any, AsyncIterator

from app.schemas import ChatCompletionRequest, ChatCompletionResponse


class Provider(ABC):
    name: str

    @abstractmethod
    async def chat_completion(self, request: ChatCompletionRequest) -> ChatCompletionResponse:
        """Return a complete OpenAI-compatible response."""

    @abstractmethod
    async def chat_completion_stream(
        self, request: ChatCompletionRequest
    ) -> AsyncIterator[dict[str, Any]]:
        """Open the upstream stream (raising GatewayError on failure) and return
        an async iterator of OpenAI-format chunk dicts."""
