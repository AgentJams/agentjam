from collections.abc import Iterator
from typing import Any

import httpx
import pytest
import respx

from agentjam import Agent, MemoryRelay, Skill, oauth_connection
from agentjam._connections import (
    ConnectionGrant,
    OAuthConnection,
)
from agentjam._errors import AgentJamError
from agentjam._oauth_callbacks import receive_oauth_callback
from agentjam.github import github_connection
from agentjam.google import google_connection
from agentjam.oauth import OAuthEndpoints
from tests.bound_grants import BoundGrants
from tests.helpers import construct_id_token, launch

GMAIL = "https://www.googleapis.com/auth/gmail.readonly"

GRANT = ConnectionGrant(requester="alice", id="task-1", principal="alice")


SETTINGS: dict[str, Any] = {
    "client_id": "client-id",
    "client_secret": "client-secret",
    "redirect_uri": "https://executor.example/oauth/callback",
}


def construct_google() -> OAuthConnection:
    return google_connection(scopes=[GMAIL], **SETTINGS)


def construct_notes(label: str | None = None) -> OAuthConnection:
    """A connection to a standard provider that isn't a platform preset, named `label` if given."""
    return oauth_connection(
        provider="notes",
        scopes=[GMAIL],
        endpoints=OAuthEndpoints(
            authorize="https://notes.example/authorize",
            token="https://notes.example/token",
        ),
        label=label,
        **SETTINGS,
    )


async def launch_with(*skills: tuple[str, list[OAuthConnection]]) -> Agent:
    return await launch(
        "inbox",
        network=MemoryRelay(),
        skills=[
            Skill(name=name, description=f"The {name} skill", connections=connections)
            for name, connections in skills
        ],
    )


async def consent_to(connection: OAuthConnection, query: str = "code=code-1") -> str:
    """The callback the provider redirects the human to once they consent on the connection's link.

    The connection keeps its grants in memory from then on, as the relay of an agent that declares it would.
    """
    BoundGrants(principal=GRANT.principal).bind(connection)
    url = await connection.authorize(GRANT)
    assert url is not None, "Expected an authorization URL"

    return f"/oauth/callback?{query}&state={httpx.URL(url).params['state']}"


@pytest.fixture
def requests() -> Iterator[list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.host == "github.com":
            return httpx.Response(200, json={"access_token": "gho_1", "scope": "repo"})

        identity = construct_id_token({"sub": "1234"})

        return httpx.Response(
            200, json={"access_token": "ya29.1", "scope": GMAIL, "id_token": identity}
        )

    with respx.mock(assert_all_called=False) as router:
        router.route().mock(side_effect=answer)
        yield seen


async def test_routes_each_callback_to_the_connection_that_started_it_though_they_share_a_redirect_uri(
    requests: list[httpx.Request],
) -> None:
    google = construct_google()
    github = github_connection(scopes=["repo"], **SETTINGS)
    agent = await launch_with(("inbox", [google, github]))
    callbacks = [await consent_to(google), await consent_to(github)]

    answers = [
        await agent.receive_oauth(callbacks[1]),
        await agent.receive_oauth(callbacks[0]),
    ]

    assert [answer.status for answer in answers] == [200, 200]
    assert (
        dict(answers[0].headers or {}).items()
        >= {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            "x-frame-options": "DENY",
        }.items()
    )
    assert (
        "<h1>You&#39;re all set</h1><p>Your GitHub account is connected, so you can close this tab.</p>"
        in (answers[0].body or "")
    )
    assert "Your Google account is connected" in (answers[1].body or "")
    assert await github.token(GRANT) == "gho_1"
    assert await google.token(GRANT) == "ya29.1"


async def test_leaves_another_providers_pending_authorization_for_it(
    requests: list[httpx.Request],
) -> None:
    google = BoundGrants(principal=GRANT.principal).bind(construct_google())
    github = github_connection(scopes=["repo"], **SETTINGS)
    callback = await consent_to(github)

    with pytest.raises(
        AgentJamError, match="The OAuth callback answers no pending authorization"
    ):
        await google.callback(callback)
    await github.callback(callback)

    assert len(requests) == 1
    assert await github.token(GRANT) == "gho_1"


async def test_tries_each_connection_of_the_provider_when_several_skills_have_one(
    requests: list[httpx.Request],
) -> None:
    first, second = construct_google(), construct_google()
    agent = await launch_with(("inbox", [first]), ("calendar", [second]))

    answer = await agent.receive_oauth(await consent_to(second))

    assert answer.status == 200
    assert await second.token(GRANT) == "ya29.1"


async def test_answers_a_second_callback_at_a_completed_link_with_a_page_saying_the_account_is_already_connected(
    requests: list[httpx.Request],
) -> None:
    first, second = construct_google(), construct_google()
    agent = await launch_with(("inbox", [first]), ("calendar", [second]))
    callback = await consent_to(second)
    await agent.receive_oauth(callback)
    requests.clear()

    answer = await agent.receive_oauth(callback)

    assert answer.status == 200
    assert (
        "<h1>You&#39;re all set</h1><p>Your Google account is already connected, so you can close this tab.</p>"
        in (answer.body or "")
    )
    assert requests == []


async def test_takes_the_callback_as_an_httpx_request(
    requests: list[httpx.Request],
) -> None:
    google = construct_google()
    agent = await launch_with(("inbox", [google]))
    callback = await consent_to(google)

    answer = await agent.receive_oauth(
        httpx.Request("GET", f"https://executor.example{callback}")
    )

    assert answer.status == 200


@pytest.mark.parametrize(
    "callback",
    [
        "/oauth/callback?code=code-1&state=google.unknown",
        "/oauth/callback?code=code-1&state=dropbox.unknown",
        "/oauth/callback?code=code-1",
    ],
    ids=["unknown state", "unknown provider", "no state"],
)
async def test_answers_a_callback_no_pending_authorization_started_with_a_400_page(
    requests: list[httpx.Request], callback: str
) -> None:
    agent = await launch_with(("inbox", [construct_google()]))

    answer = await agent.receive_oauth(callback)

    assert answer.status == 400
    assert "<h1>Couldn&#39;t connect your account</h1>" in (answer.body or "")
    assert "answers no pending authorization" in (answer.body or "")
    assert 'class="button"' not in (answer.body or "")
    assert requests == []


async def test_answers_denied_consent_with_a_400_page_naming_the_denial() -> None:
    google = construct_google()
    agent = await launch_with(("inbox", [google]))
    callback = await consent_to(google, "error=%3Cb%3Edenied%3C%2Fb%3E")

    answer = await agent.receive_oauth(callback)

    assert answer.status == 400
    assert "The human denied access (&lt;b&gt;denied&lt;/b&gt;)" in (answer.body or "")
    assert "<b>" not in (answer.body or "")


async def test_answers_a_failed_code_exchange_with_a_400_page_linking_to_where_the_human_tries_again() -> (
    None
):
    google = construct_google()
    agent = await launch_with(("inbox", [google]))
    callback = await consent_to(google)

    with respx.mock(assert_all_called=False) as router:
        router.route().mock(
            return_value=httpx.Response(500, json={"error": "server_error"})
        )
        answer = await agent.receive_oauth(callback)

    retry = await google.authorize(GRANT)

    assert answer.status == 400
    assert (
        "Connecting the google account failed: The provider refused the token request: server_error"
        in (answer.body or "")
    )
    assert (
        f'<a class="button" href="{(retry or "").replace("&", "&amp;")}">Try again</a>'
        in (answer.body or "")
    )


async def test_names_a_connection_by_the_label_its_given_else_by_its_provider(
    requests: list[httpx.Request],
) -> None:
    labeled = construct_notes("Notes <Beta>")
    unlabeled = construct_notes()

    answers = [
        await receive_oauth_callback([labeled], await consent_to(labeled)),
        await receive_oauth_callback([unlabeled], await consent_to(unlabeled)),
    ]

    assert "Your Notes &lt;Beta&gt; account is connected" in (answers[0].body or "")
    assert "Your notes account is connected" in (answers[1].body or "")
