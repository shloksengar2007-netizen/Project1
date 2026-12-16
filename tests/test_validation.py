import pytest

from tests.conftest import fake_client

MSG = [{"role": "user", "content": "hi"}]


@pytest.mark.parametrize(
    "body",
    [
        {"model": "gpt-4o-mini"},                                          # no messages
        {"model": "gpt-4o-mini", "messages": []},                          # empty messages
        {"model": "gpt-4o-mini", "messages": [{"role": "robot", "content": "x"}]},  # bad role
        {"model": "gpt-4o-mini", "messages": MSG, "temperature": 5},       # out of range
        {"model": "gpt-4o-mini", "messages": MSG, "max_tokens": 0},        # out of range
        {"model": "gpt-4o-mini", "messages": "hello"},                     # wrong type
    ],
)
def test_invalid_body_returns_400_openai_error(make, body):
    sdk = fake_client()
    r = make(sdk).post("/v1/chat/completions", json=body)
    assert r.status_code == 400
    err = r.json()["error"]
    assert err["type"] == "invalid_request_error"
    assert err["code"] == "invalid_request_body"
    assert err["message"]
    sdk.chat.completions.create.assert_not_called()


def test_malformed_json_returns_400(make):
    r = make(fake_client()).post(
        "/v1/chat/completions", content="{not json", headers={"Content-Type": "application/json"}
    )
    assert r.status_code == 400
    assert r.json()["error"]["type"] == "invalid_request_error"


def test_unknown_route_returns_openai_style_404(make):
    r = make(fake_client()).get("/nope")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"
