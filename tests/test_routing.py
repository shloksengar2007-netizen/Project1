import pytest

from app.errors import GatewayError
from app.model_router import MODEL_ROUTES, ModelRouter
from tests.conftest import fake_client


@pytest.mark.parametrize("model", ["gpt-4o", "gpt-4o-mini"])
def test_models_route_to_openai(model):
    assert MODEL_ROUTES[model] == "openai"
    assert ModelRouter().provider_name_for(model) == "openai"


def test_router_resolves_and_caches_provider():
    calls = []

    def factory():
        calls.append(1)
        return object()

    router = ModelRouter(provider_factories={"openai": factory})
    assert router.resolve("gpt-4o") is router.resolve("gpt-4o-mini")
    assert len(calls) == 1


def test_unsupported_model_raises():
    with pytest.raises(GatewayError) as e:
        ModelRouter().resolve("claude-3")
    assert e.value.status_code == 404 and e.value.code == "model_not_found"


def test_each_requested_model_is_sent_to_provider(make):
    sdk = fake_client()
    client = make(sdk)
    for model in ("gpt-4o", "gpt-4o-mini"):
        client.post("/v1/chat/completions", json={"model": model, "messages": [{"role": "user", "content": "x"}]})
    models = [c.kwargs["model"] for c in sdk.chat.completions.create.call_args_list]
    assert models == ["gpt-4o", "gpt-4o-mini"]
