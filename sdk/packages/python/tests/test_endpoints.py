import pytest

from agentjam._relay.endpoints import Endpoints, encode_component, resolve_endpoints

HOSTED = Endpoints(
    relay_url="wss://relay.agentjam.com",
    api_url="https://api.agentjam.com",
    proxy_url="https://proxy.agentjam.com",
)


def test_defaults_to_the_hosted_network() -> None:
    assert resolve_endpoints({}) == HOSTED


@pytest.mark.parametrize(
    "environment", ["development", "dev", "production", "prod", "test"]
)
def test_ignores_the_runtime_environment(environment: str) -> None:
    assert resolve_endpoints({"PYTHON_ENV": environment}) == HOSTED


def test_lets_environment_variables_override_the_hosted_network() -> None:
    endpoints = resolve_endpoints(
        {
            "AGENTJAM_RELAY_URL": "wss://relay.example.test",
            "AGENTJAM_API_URL": "https://api.example.test",
            "AGENTJAM_PROXY_URL": "https://proxy.example.test",
        }
    )

    assert endpoints == Endpoints(
        relay_url="wss://relay.example.test",
        api_url="https://api.example.test",
        proxy_url="https://proxy.example.test",
    )


def test_falls_back_to_the_hosted_network_for_each_url_left_empty() -> None:
    assert (
        resolve_endpoints({"AGENTJAM_RELAY_URL": "", "AGENTJAM_API_URL": ""}) == HOSTED
    )


def test_reads_the_process_environment_by_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AGENTJAM_API_URL", "https://api.example.test")

    assert resolve_endpoints().api_url == "https://api.example.test"


@pytest.mark.parametrize(
    ("value", "encoded"),
    [
        ("bob", "bob"),
        ("a b/c", "a%20b%2Fc"),
        ("it's (ok)!*", "it's%20(ok)!*"),
        ("é", "%C3%A9"),
    ],
)
def test_encodes_a_name_as_a_uri_component(value: str, encoded: str) -> None:
    assert encode_component(value) == encoded
