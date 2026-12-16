import openai
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.model_router import ModelRouter, get_model_router
from tests.conftest import FAKE_KEY, fake_client, http_response

BODY = {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]}


def test_missing_api_key(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr("app.config.load_dotenv", lambda *a, **k: None, raising=False)
    app.dependency_overrides[get_model_router] = lambda: ModelRouter()  # real factory
    r = TestClient(app, raise_server_exceptions=False).post("/v1/chat/completions", json=BODY)
    assert r.status_code == 500
    err = r.json()["error"]
    assert err["code"] == "missing_api_key" and err["type"] == "server_error"


def test_placeholder_api_key_counts_as_missing(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "your_openai_api_key")
    app.dependency_overrides[get_model_router] = lambda: ModelRouter()
    r = TestClient(app, raise_server_exceptions=False).post("/v1/chat/completions", json=BODY)
    assert r.status_code == 500 and r.json()["error"]["code"] == "missing_api_key"


def test_unsupported_model_endpoint(make):
    sdk = fake_client()
    r = make(sdk).post(
        "/v1/chat/completions",
        json={"model": "does-not-exist", "messages": BODY["messages"]},
    )
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "model_not_found"
    assert r.json()["error"]["param"] == "model"
    sdk.chat.completions.create.assert_not_called()


def test_unsupported_model_reported_even_without_api_key(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    app.dependency_overrides[get_model_router] = lambda: ModelRouter()
    r = TestClient(app, raise_server_exceptions=False).post(
        "/v1/chat/completions", json={"model": "nope", "messages": BODY["messages"]}
    )
    assert r.status_code == 404


@pytest.mark.parametrize(
    "error, status, code",
    [
        (openai.AuthenticationError(f"Incorrect API key provided: {FAKE_KEY}", response=http_response(401), body=None), 502, "provider_authentication_error"),
        (openai.PermissionDeniedError("denied", response=http_response(403), body=None), 502, "provider_authentication_error"),
        (openai.RateLimitError("slow down", response=http_response(429), body=None), 429, "provider_rate_limit"),
        (openai.InternalServerError("boom", response=http_response(500), body=None), 502, "provider_api_error"),
        (openai.APITimeoutError(request=http_response(200).request), 504, "provider_timeout"),
        (openai.APIConnectionError(request=http_response(200).request), 502, "provider_connection_error"),
        (openai.BadRequestError("bad param", response=http_response(400), body=None), 400, "provider_bad_request"),
        (openai.NotFoundError("no model", response=http_response(404), body=None), 404, "model_not_found"),
    ],
)
def test_provider_errors_are_mapped(make, error, status, code):
    r = make(fake_client(error=error)).post("/v1/chat/completions", json=BODY)
    assert r.status_code == status
    err = r.json()["error"]
    assert err["code"] == code
    assert set(err) == {"message", "type", "param", "code"}
    assert FAKE_KEY not in r.text


def test_unexpected_error_returns_generic_500_without_traceback(make):
    r = make(fake_client(error=RuntimeError("secret internal detail sk-abc"))).post(
        "/v1/chat/completions", json=BODY
    )
    assert r.status_code == 500
    err = r.json()["error"]
    assert err["code"] == "internal_error"
    assert "secret internal detail" not in r.text
    assert "Traceback" not in r.text


def test_streaming_provider_error_before_stream_is_http_error(make):
    err = openai.RateLimitError("slow", response=http_response(429), body=None)
    r = make(fake_client(error=err)).post("/v1/chat/completions", json={**BODY, "stream": True})
    assert r.status_code == 429
