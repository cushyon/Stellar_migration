import importlib.util
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main
from main import app, auth_settings

TOKEN = os.environ["ENGINE_AUTH_TOKEN"]
OTHER_TOKEN = "another-token-0123456789abcdefghij"
MAIN_PATH = Path(__file__).resolve().parent.parent / "main.py"

VALID_REQUEST = {
    "price_risky": 0.5,
    "price_safe": 1.0,
    "nav": 10000.0,
    "max_nav": 10000.0,
    "risky_amount": 10000.0,
    "safe_amount": 5000.0,
    "initial_capital": 10000.0,
}

client = TestClient(app)


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def start_engine(monkeypatch, **env):
    # A second copy of the engine with other settings. An empty value is no value.
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    spec = importlib.util.spec_from_file_location("engine_under_test", MAIN_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_no_header_is_refused():
    response = client.post("/strategy/stellar", json=VALID_REQUEST)

    assert response.status_code == 401
    assert response.json()["status"] == "error"
    assert response.json()["message"] == "Unauthorized"


def test_wrong_token_is_refused():
    assert client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(OTHER_TOKEN)).status_code == 401
    assert client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(TOKEN + "x")).status_code == 401
    assert client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(TOKEN[:-1])).status_code == 401
    assert client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer("")).status_code == 401


def test_wrong_scheme_is_refused():
    for header in [f"Basic {TOKEN}", f"Token {TOKEN}", TOKEN, f"Bearer{TOKEN}"]:
        response = client.post("/strategy/stellar", json=VALID_REQUEST, headers={"Authorization": header})
        assert response.status_code == 401, header


def test_right_token_passes():
    assert client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(TOKEN)).status_code == 200
    # The scheme name has no letter case (RFC 9110).
    response = client.post("/strategy/stellar", json=VALID_REQUEST, headers={"Authorization": f"bearer {TOKEN}"})
    assert response.status_code == 200


def test_refusal_comes_before_the_body_check():
    assert client.post("/strategy/stellar", json={"price_risky": "invalid"}).status_code == 401
    assert client.post("/strategy/stellar", content=b"not json").status_code == 401


def test_a_path_that_is_not_open_needs_the_token():
    assert client.get("/strategy/other").status_code == 401
    assert client.get("/strategy/other", headers=bearer(TOKEN)).status_code == 404


def test_root_and_health_stay_open():
    assert client.get("/").status_code == 200
    assert client.get("/health").status_code == 200
    assert client.get("/health").json()["status"] == "healthy"


def test_start_settings():
    assert auth_settings({}) == ("", False)
    assert auth_settings({"STELLAR_NETWORK": "", "ENGINE_AUTH_TOKEN": "  "}) == ("", False)
    assert auth_settings({"STELLAR_NETWORK": "testnet", "ENGINE_AUTH_TOKEN": TOKEN}) == (TOKEN, False)
    assert auth_settings({"STELLAR_NETWORK": " Mainnet ", "ENGINE_AUTH_TOKEN": TOKEN}) == (TOKEN, True)


def test_short_token_is_refused_at_start():
    with pytest.raises(RuntimeError, match="32 characters"):
        auth_settings({"ENGINE_AUTH_TOKEN": "x" * 31})
    assert auth_settings({"ENGINE_AUTH_TOKEN": "x" * 32}) == ("x" * 32, False)


def test_mainnet_needs_a_token_at_start():
    with pytest.raises(RuntimeError, match="ENGINE_AUTH_TOKEN"):
        auth_settings({"STELLAR_NETWORK": "mainnet"})
    with pytest.raises(RuntimeError, match="ENGINE_AUTH_TOKEN"):
        auth_settings({"STELLAR_NETWORK": "mainnet", "ENGINE_AUTH_TOKEN": ""})


def test_unknown_network_is_refused_at_start():
    for value in ["public", "pubnet", "production"]:
        with pytest.raises(RuntimeError, match="STELLAR_NETWORK"):
            auth_settings({"STELLAR_NETWORK": value, "ENGINE_AUTH_TOKEN": TOKEN})


def test_engine_with_no_token_answers_as_before(monkeypatch, capsys):
    # The variables of the testnet service on 2026-12-09: production image, no network, no token.
    engine = start_engine(monkeypatch, ENVIRONMENT="production", STELLAR_NETWORK="", ENGINE_AUTH_TOKEN="")
    open_client = TestClient(engine.app)

    assert "WARNING: ENGINE_AUTH_TOKEN has no value" in capsys.readouterr().out
    assert open_client.post("/strategy/stellar", json=VALID_REQUEST).status_code == 200
    assert open_client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(TOKEN)).status_code == 200
    for path in ["/", "/health", "/docs", "/redoc", "/openapi.json"]:
        assert open_client.get(path).status_code == 200, path


def test_testnet_engine_with_a_token_keeps_its_docs_pages(monkeypatch):
    engine = start_engine(monkeypatch, STELLAR_NETWORK="testnet", ENGINE_AUTH_TOKEN=OTHER_TOKEN)
    testnet_client = TestClient(engine.app)

    assert testnet_client.post("/strategy/stellar", json=VALID_REQUEST).status_code == 401
    assert testnet_client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(TOKEN)).status_code == 401
    assert testnet_client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(OTHER_TOKEN)).status_code == 200
    for path in ["/docs", "/redoc", "/openapi.json"]:
        assert testnet_client.get(path).status_code == 200, path


def test_mainnet_engine_serves_no_docs_pages(monkeypatch):
    engine = start_engine(monkeypatch, STELLAR_NETWORK="mainnet", ENGINE_AUTH_TOKEN=OTHER_TOKEN)
    mainnet_client = TestClient(engine.app)

    for path in ["/docs", "/redoc", "/openapi.json"]:
        assert mainnet_client.get(path).status_code == 401, path
        assert mainnet_client.get(path, headers=bearer(OTHER_TOKEN)).status_code == 404, path
    assert mainnet_client.get("/health").status_code == 200
    assert mainnet_client.post("/strategy/stellar", json=VALID_REQUEST).status_code == 401
    assert mainnet_client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(OTHER_TOKEN)).status_code == 200


def test_mainnet_engine_does_not_start_with_no_token(monkeypatch):
    with pytest.raises(RuntimeError, match="ENGINE_AUTH_TOKEN"):
        start_engine(monkeypatch, STELLAR_NETWORK="mainnet", ENGINE_AUTH_TOKEN="")


def test_token_is_not_in_the_log(monkeypatch, capsys):
    engine = start_engine(monkeypatch, STELLAR_NETWORK="mainnet", ENGINE_AUTH_TOKEN=OTHER_TOKEN)
    logged_client = TestClient(engine.app)
    logged_client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(OTHER_TOKEN))
    logged_client.post("/strategy/stellar", json=VALID_REQUEST, headers=bearer(TOKEN))
    logged_client.post("/strategy/stellar", json=VALID_REQUEST)

    out = capsys.readouterr()
    assert "Response status: 401" in out.out
    assert OTHER_TOKEN not in out.out + out.err
    assert TOKEN not in out.out + out.err


def test_the_first_engine_keeps_its_settings():
    # The other tests start more engines. The engine of `main` must not change.
    assert main.AUTH_TOKEN == TOKEN
    assert main.MAINNET is False
