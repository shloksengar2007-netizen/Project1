import json

from tests.conftest import fake_client, make_chunk, make_completion

BODY = {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "Hello, gateway!"}]}


def test_health(make):
    client = make(fake_client())
    r = client.get("/health")
    assert r.status_code == 200 and r.json() == {"status": "ok"}


def test_valid_chat_completion(make):
    sdk = fake_client()
    r = make(sdk).post("/v1/chat/completions", json={**BODY, "temperature": 0.2, "max_tokens": 50})
    assert r.status_code == 200
    data = r.json()
    assert data["object"] == "chat.completion"
    assert data["choices"][0]["message"] == {"role": "assistant", "content": "Hello from the mock!"}
    assert data["choices"][0]["finish_reason"] == "stop"
    assert data["usage"] == {"prompt_tokens": 9, "completion_tokens": 5, "total_tokens": 14}

    kwargs = sdk.chat.completions.create.call_args.kwargs
    assert kwargs["model"] == "gpt-4o-mini"
    assert kwargs["temperature"] == 0.2
    assert kwargs["max_tokens"] == 50
    assert kwargs["messages"] == [{"role": "user", "content": "Hello, gateway!"}]
    assert "stream" not in kwargs


def test_default_model_used_when_model_omitted(make, monkeypatch):
    monkeypatch.setenv("DEFAULT_MODEL", "gpt-4o")
    sdk = fake_client()
    r = make(sdk).post("/v1/chat/completions", json={"messages": BODY["messages"]})
    assert r.status_code == 200
    assert sdk.chat.completions.create.call_args.kwargs["model"] == "gpt-4o"


def test_streaming_returns_sse(make):
    chunks = [make_chunk("Hel"), make_chunk("lo"), make_chunk(None, finish="stop")]
    sdk = fake_client(stream_chunks=chunks)
    r = make(sdk).post("/v1/chat/completions", json={**BODY, "stream": True})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    lines = [l for l in r.text.split("\n\n") if l]
    assert lines[-1] == "data: [DONE]"
    payloads = [json.loads(l[len("data: "):]) for l in lines[:-1]]
    text = "".join(p["choices"][0]["delta"].get("content", "") for p in payloads)
    assert text == "Hello"
    assert sdk.chat.completions.create.call_args.kwargs["stream"] is True
