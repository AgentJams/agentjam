import pytest

from agentjam._errors import AgentJamError
from agentjam._types import AllowedRequest, SecretConnection
from agentjam.datadog import datadog_connection
from agentjam.grafana import grafana_connection
from agentjam.posthog import posthog_connection
from agentjam.splunk import splunk_connection


@pytest.mark.parametrize(
    ("provider", "connection"),
    [
        ("datadog", datadog_connection()),
        ("grafana", grafana_connection()),
        ("splunk", splunk_connection()),
        ("posthog", posthog_connection()),
    ],
    ids=["datadog", "grafana", "splunk", "posthog"],
)
def test_declares_the_provider_alone_leaving_its_fields_to_the_credentials_defaults(
    provider: str, connection: SecretConnection
) -> None:
    assert connection == SecretConnection(provider=provider)


def test_sends_the_descriptions_it_names_with_no_spec() -> None:
    connection = datadog_connection(
        descriptions={"apiKey": "An API key that reads monitors"}
    )

    assert connection == SecretConnection(
        provider="datadog", descriptions={"apiKey": "An API key that reads monitors"}
    )


def test_passes_the_allowed_requests_through_checking_them_like_secret_connection() -> (
    None
):
    allow = [AllowedRequest(method="GET", path="/api/v1/monitor/*")]

    assert grafana_connection(allow=allow).allow == allow
    with pytest.raises(AgentJamError, match="must start with /"):
        grafana_connection(allow=[AllowedRequest(method="GET", path="api")])


def test_only_takes_descriptions_of_the_presets_fields() -> None:
    with pytest.raises(
        AgentJamError, match='The datadog connection has no "token" field to describe'
    ):
        datadog_connection(descriptions={"token": "A token"})  # type: ignore[dict-item]
