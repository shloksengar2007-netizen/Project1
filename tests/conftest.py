import httpx
import openai
import pytest
from fastapi.testclient import TestClient
from unittest.mock import AsyncMock, MagicMock
from openai.types.chat import ChatCompletion, ChatCompletionChunk, ChatCompletionMessage
from openai.types.chat.chat_completion import Choice as OAChoice
from openai.types.chat.chat_completion_chunk import Choice as OAChunkChoice, ChoiceDelta
from openai.types.completion_usage import CompletionUsage

from app.main import app
from app.model_router import ModelRouter, get_model_router
from app.providers import OpenAIProvider

FAKE_KEY = "sk-test-SECRET-1234567890"


def make_completion(content="Hello from the mock!", model="gpt-4o-mini-2024-07-18"):
    return ChatCompletion(
        id="chatcmpl-mock123",
        object="chat.completion",
        created=1700000000,
        model=model,
        choices=[
            OAChoice(
                index=0,
                finish_reason="stop",
                message=ChatCompletionMessage(role="assistant", content=content),
            )
        ],
        usage=CompletionUsage(prompt_tokens=9, completion_tokens=5, total_tokens=14),
    )


def make_chunk(text, finish=None):
    return ChatCompletionChunk(
        id="chatcmpl-mock123",
        object="chat.completion.chunk",
        created=1700000000,
        model="gpt-4o-mini",
        choices=[
            OAChunkChoice(index=0, delta=ChoiceDelta(content=text), finish_reason=finish)
        ],
    )


async def _aiter(items):
    for item in items:
        yield item


def fake_client(response=None, error=None, stream_chunks=None):
    """Mock of AsyncOpenAI: client.chat.completions.create(...)"""
    client = MagicMock()
    if error is not None:
        client.chat.completions.create = AsyncMock(side_effect=error)
    elif stream_chunks is not None:
        client.chat.completions.create = AsyncMock(return_value=_aiter(stream_chunks))
    else:
        client.chat.completions.create = AsyncMock(return_value=response or make_completion())
    return client


def http_response(status):
    return httpx.Response(status, request=httpx.Request("POST", "https://api.openai.com/v1/x"))


def make_client(client_mock):
    """TestClient whose router uses an OpenAIProvider backed by the given mock SDK client."""
    provider = OpenAIProvider(client=client_mock)
    router = ModelRouter(provider_factories={"openai": lambda: provider})
    app.dependency_overrides[get_model_router] = lambda: router
    # raise_server_exceptions=False so unexpected errors are returned as real 500s
    return TestClient(app, raise_server_exceptions=False)


@pytest.fixture(autouse=True)
def _reset(monkeypatch):
    get_model_router.cache_clear()
    app.dependency_overrides.clear()
    monkeypatch.setenv("DEFAULT_MODEL", "gpt-4o-mini")
    yield
    app.dependency_overrides.clear()
    get_model_router.cache_clear()


@pytest.fixture
def make():
    return make_client
