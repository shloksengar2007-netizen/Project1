from app.providers.openai_provider import build_params, map_completion
from app.schemas import ChatCompletionRequest
from tests.conftest import make_completion


def test_map_completion_full():
    out = map_completion(make_completion("Hi there", model="gpt-4o-2024-08-06"))
    d = out.model_dump()
    assert d["id"] == "chatcmpl-mock123"
    assert d["object"] == "chat.completion"
    assert d["created"] == 1700000000
    assert d["model"] == "gpt-4o-2024-08-06"
    assert d["choices"] == [
        {"index": 0, "message": {"role": "assistant", "content": "Hi there"}, "finish_reason": "stop"}
    ]
    assert d["usage"] == {"prompt_tokens": 9, "completion_tokens": 5, "total_tokens": 14}


def test_map_completion_without_usage():
    raw = make_completion()
    raw.usage = None
    assert map_completion(raw).usage is None


def test_build_params_only_includes_provided_options():
    req = ChatCompletionRequest(
        model="gpt-4o", messages=[{"role": "user", "content": "x"}], temperature=0.5
    )
    params = build_params(req)
    assert params == {
        "model": "gpt-4o",
        "messages": [{"role": "user", "content": "x"}],
        "temperature": 0.5,
    }
