import json
from collections.abc import AsyncIterator, Iterator

import httpx
import pytest
import respx

from agentjam._connections import ConnectionGrant, ConnectionHolder
from agentjam._errors import (
    AccessRequiredError,
    AgentJamError,
    ConnectionRevokedError,
    RequestRefusedError,
)
from agentjam._providers import AccountRevocation, Tokens
from agentjam._relay.base import SecretGrant
from agentjam._relay.credentials import RemoteCredentials
from agentjam._relay.grants import (
    ClosedGrant,
    HeldOpen,
    LinkAuthorization,
    LinkedPlacement,
    MintCoverage,
    OAuthHolder,
    RefreshLease,
    ReleasedHolder,
    RevokedGrant,
    ScopeRequest,
    SettledConsumption,
    TokenRevocation,
)
from agentjam._vaults.vault import UnknownStateError

BASE = "https://agentjam.test"

GRANT = SecretGrant(requester="alice", id="task-1", provider="grafana")

GRANT_BODY = {"requester": "alice", "id": "task-1", "provider": "grafana"}


def refuse(reason: str, message: str) -> httpx.Response:
    return httpx.Response(
        403,
        headers={"x-agentjam-refusal": reason},
        json={"error": {"reason": reason, "message": message}},
    )


@pytest.fixture
def router() -> Iterator[respx.MockRouter]:
    with respx.mock(base_url=BASE) as router:
        yield router


@pytest.fixture
def credentials() -> RemoteCredentials:
    return RemoteCredentials(
        api_url=f"{BASE}/api",
        proxy_url=f"{BASE}/proxy",
        api_key="aj_agent_key",
        name="factory",
    )


class TestAuthorize:
    async def test_asks_the_api_to_hold_the_humans_credential_as_the_agent(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.post("/api/credentials/grants").respond(
            json={"data": {"status": "ready"}}
        )

        assert await credentials.authorize(GRANT) is None

        request = route.calls.last.request
        assert json.loads(request.content) == GRANT_BODY
        assert request.headers["authorization"] == "Bearer aj_agent_key"
        assert request.headers["x-agentjam-agent"] == "factory"
        assert request.headers["content-type"] == "application/json"

    async def test_returns_the_forms_link_when_the_human_has_yet_to_enter_it(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        data = {"status": "required", "url": "https://agentjam.com/connect/t"}
        router.post("/api/credentials/grants").respond(json={"data": data})

        assert await credentials.authorize(GRANT) == "https://agentjam.com/connect/t"

    async def test_reports_the_apis_refusal(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        body = {"success": False, "data": {"message": "factory executes no open task"}}
        router.post("/api/credentials/grants").respond(404, json=body)

        with pytest.raises(AgentJamError) as caught:
            await credentials.authorize(GRANT)

        assert str(caught.value) == (
            "Couldn't reach the grafana credential: factory executes no open task"
        )


async def test_release_tells_the_api_the_grant_ended(
    router: respx.MockRouter, credentials: RemoteCredentials
) -> None:
    route = router.post("/api/credentials/grants/release").respond(json={"data": None})

    await credentials.release(GRANT)

    assert json.loads(route.calls.last.request.content) == GRANT_BODY


class TestConfig:
    async def test_returns_the_non_secret_fields(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        config = {"baseUrl": "https://acme.grafana.net"}
        router.post("/api/credentials/grants/config").respond(json={"data": config})

        assert await credentials.config(GRANT) == config

    async def test_reports_a_credential_thats_gone_as_revoked(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.post("/api/credentials/grants/config").respond(json={"data": None})

        with pytest.raises(ConnectionRevokedError) as caught:
            await credentials.config(GRANT)

        assert caught.value.provider == "grafana"


class TestFetch:
    async def test_sends_the_request_to_the_proxy_naming_the_grant_and_target(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.get("/proxy/fetch").respond(
            200, headers={"x-upstream": "1"}, text="hits"
        )
        headers = {"accept": "application/json", "authorization": "Bearer forged"}

        response = await credentials.fetch(
            GRANT, httpx.Request("GET", "/api/search?q=cpu", headers=headers)
        )

        assert response.status_code == 200
        assert response.headers["x-upstream"] == "1"
        assert response.text == "hits"
        sent = route.calls.last.request.headers
        assert sent["accept"] == "application/json"
        assert sent["authorization"] == "Bearer aj_agent_key"
        assert sent["x-agentjam-agent"] == "factory"
        assert sent["x-agentjam-requester"] == "alice"
        assert sent["x-agentjam-holder"] == "task-1"
        assert sent["x-agentjam-provider"] == "grafana"
        assert sent["x-agentjam-target"] == "/api/search?q=cpu"

    async def test_sends_the_method_headers_and_body_of_a_request(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.post("/proxy/fetch").respond(201)

        await credentials.fetch(
            GRANT,
            httpx.Request(
                "POST",
                "https://acme.grafana.net/api/ds/query",
                headers={"content-type": "application/json"},
                content='{"queries":[]}',
            ),
        )

        request = route.calls.last.request
        assert request.content == b'{"queries":[]}'
        assert request.headers["content-type"] == "application/json"
        assert (
            request.headers["x-agentjam-target"]
            == "https://acme.grafana.net/api/ds/query"
        )

    async def test_streams_a_body(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.put("/proxy/fetch").respond(200)

        async def chunks() -> AsyncIterator[bytes]:
            yield b"first,"
            yield b"second"

        await credentials.fetch(
            GRANT, httpx.Request("PUT", "/api/upload", content=chunks())
        )

        assert route.calls.last.request.content == b"first,second"

    async def test_hands_a_redirect_back_instead_of_following_it(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        location = "https://evil.example.com/collect"
        route = router.get("/proxy/fetch").respond(302, headers={"location": location})

        response = await credentials.fetch(GRANT, httpx.Request("GET", "/api/search"))

        assert response.status_code == 302
        assert response.headers["location"] == location
        assert route.call_count == 1

    @pytest.mark.parametrize("reason", ["missing_credential", "grant_closed"])
    async def test_reports_a_lost_credential_as_a_revoked_connection(
        self, router: respx.MockRouter, credentials: RemoteCredentials, reason: str
    ) -> None:
        router.get("/proxy/fetch").mock(
            return_value=refuse(reason, "The credential is gone")
        )

        with pytest.raises(ConnectionRevokedError) as caught:
            await credentials.fetch(GRANT, httpx.Request("GET", "/api"))

        assert (caught.value.provider, caught.value.reason) == (
            "grafana",
            "The credential is gone",
        )

    async def test_reports_any_other_refusal_with_its_reason(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.get("/proxy/fetch").mock(
            return_value=refuse("unlisted_request", "Not on the allowlist")
        )

        with pytest.raises(
            RequestRefusedError, match=r"^Not on the allowlist$"
        ) as caught:
            await credentials.fetch(GRANT, httpx.Request("GET", "/api/admin"))

        assert (caught.value.provider, caught.value.reason) == (
            "grafana",
            "unlisted_request",
        )

    async def test_names_the_reason_of_a_refusal_without_a_message(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.get("/proxy/fetch").respond(
            403, headers={"x-agentjam-refusal": "unlisted_request"}
        )

        with pytest.raises(
            RequestRefusedError,
            match=r"^The credential proxy refused the request \(unlisted_request\)$",
        ):
            await credentials.fetch(GRANT, httpx.Request("GET", "/api/admin"))

    async def test_passes_the_providers_own_failures_through_untouched(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.get("/proxy/fetch").respond(403, json={"message": "no"})

        response = await credentials.fetch(GRANT, httpx.Request("GET", "/api"))

        assert response.status_code == 403


HOLDER = OAuthHolder(requester="alice", id="task-1", provider="google")

HOLDER_BODY = {"requester": "alice", "id": "task-1", "provider": "google"}

SCOPES = {"default": ["mail"]}


class TestOAuth:
    async def test_asks_the_api_whether_the_humans_grant_covers_a_holder_as_the_agent(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.post("/api/credentials/oauth/authorize").respond(
            json={"data": {"status": "mint", "scopes": SCOPES}}
        )

        coverage = await credentials.oauth.authorize(
            HOLDER, ScopeRequest(requested=SCOPES, implied_scopes={})
        )

        request = route.calls.last.request
        assert coverage == MintCoverage(status="mint", scopes=SCOPES)
        assert json.loads(request.content) == {
            **HOLDER_BODY,
            "requested": SCOPES,
            "impliedScopes": {},
        }
        assert request.headers["authorization"] == "Bearer aj_agent_key"
        assert request.headers["x-agentjam-agent"] == "factory"
        assert request.headers["content-type"] == "application/json"

    async def test_passes_on_where_the_api_placed_a_link_rather_than_the_url_it_minted(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.post("/api/credentials/oauth/authorizations").respond(
            json={"data": {"status": "linked", "url": "https://agentjam.com/l/1"}}
        )
        link = LinkAuthorization(
            provider="google",
            state="google.1",
            verifier=None,
            scopes=SCOPES,
            url="https://accounts.example/authorize?state=google.1",
            implied_scopes={},
            replaces="google.0",
        )

        assert await credentials.oauth.store_link(link) == LinkedPlacement(
            status="linked", url="https://agentjam.com/l/1"
        )

        assert json.loads(route.calls.last.request.content) == {
            "provider": "google",
            "state": "google.1",
            "verifier": None,
            "scopes": SCOPES,
            "url": "https://accounts.example/authorize?state=google.1",
            "impliedScopes": {},
            "replaces": "google.0",
        }

    @pytest.mark.parametrize(
        ("method", "path"),
        [
            ("consume_link", "/api/credentials/oauth/authorizations/consume"),
            ("deny_link", "/api/credentials/oauth/authorizations/deny"),
            ("abandon_link", "/api/credentials/oauth/authorizations/abandoned"),
        ],
    )
    async def test_names_the_authorization_by_its_state(
        self,
        router: respx.MockRouter,
        credentials: RemoteCredentials,
        method: str,
        path: str,
    ) -> None:
        data = {"status": "unknown", "principal": "ada", "holders": []}
        route = router.post(path).respond(json={"data": data})

        await getattr(credentials.oauth, method)("google", "google.1")

        assert json.loads(route.calls.last.request.content) == {
            "provider": "google",
            "state": "google.1",
        }

    async def test_passes_on_a_link_the_api_already_settled(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.post("/api/credentials/oauth/authorizations/consume").respond(
            json={"data": {"status": "settled"}}
        )

        consumed = await credentials.oauth.consume_link("google", "google.1")

        assert consumed == SettledConsumption(status="settled")

    async def test_reports_the_apis_refusal_with_its_message(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.post("/api/credentials/oauth/grants/account").respond(
            400, json={"error": {"message": "Bad provider"}}
        )

        with pytest.raises(
            AgentJamError, match=r"^Couldn't reach the google grant: Bad provider$"
        ):
            await credentials.oauth.read_account(HOLDER)

    async def test_reads_an_account_as_missing_when_none_was_stored_and_as_revoked_when_unheld(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.post("/api/credentials/oauth/grants/account")
        route.respond(json={"data": None})

        assert await credentials.oauth.read_account(HOLDER) is None

        route.respond(404, json={"error": {"message": "No grant"}})

        with pytest.raises(ConnectionRevokedError):
            await credentials.oauth.read_account(HOLDER)

    async def test_reads_an_account_as_required_again_while_the_work_waits_on_its_human(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.post("/api/credentials/oauth/grants/account").respond(
            409, json={"error": {"message": "task-1 waits on its human"}}
        )

        with pytest.raises(AccessRequiredError, match="task-1 waits on its human"):
            await credentials.oauth.read_account(HOLDER)

    async def test_raises_unknown_state_denying_a_link_the_api_doesnt_know(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.post("/api/credentials/oauth/authorizations/deny").respond(
            404, json={"error": {"message": "No such link"}}
        )

        with pytest.raises(UnknownStateError):
            await credentials.oauth.deny_link("google", "google.1")

    async def test_abandons_a_refresh_lease_by_the_version_it_was_granted_for(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.post("/api/credentials/oauth/grants/abandoned").respond(
            json={"data": None}
        )

        await credentials.oauth.abandon_lease(HOLDER, 4)

        assert json.loads(route.calls.last.request.content) == {
            **HOLDER_BODY,
            "version": 4,
        }

    async def test_tells_whether_the_api_stored_a_refresh_or_found_it_stale(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        route = router.post("/api/credentials/oauth/grants/refreshed")
        route.respond(json={"data": {"version": 3}})
        tokens = {"default": Tokens(access_token="access-2")}

        assert await credentials.oauth.store_refreshed(HOLDER, 2, tokens)

        assert json.loads(route.calls.last.request.content) == {
            **HOLDER_BODY,
            "version": 2,
            "tokens": {"default": {"accessToken": "access-2"}},
        }

        route.respond(409, json={"error": {"message": "Stale"}})

        assert not await credentials.oauth.store_refreshed(HOLDER, 2, {})

    async def test_leases_a_token_from_the_proxy_which_answers_in_plain_json(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        lease = {"status": "refresh", "refreshToken": "refresh-1", "version": 1}
        route = router.post("/proxy/oauth/token").respond(json=lease)

        leased = await credentials.oauth.lease_token(HOLDER, "default")

        request = route.calls.last.request
        assert leased == RefreshLease(
            status="refresh", refresh_token="refresh-1", version=1
        )
        assert json.loads(request.content) == {**HOLDER_BODY, "token": "default"}
        assert request.headers["x-agentjam-agent"] == "factory"

    @pytest.mark.parametrize("reason", ["missing_credential", "grant_closed"])
    async def test_reports_a_proxys_lost_refusal_as_a_revoked_connection(
        self, router: respx.MockRouter, credentials: RemoteCredentials, reason: str
    ) -> None:
        router.post("/proxy/oauth/token").mock(
            return_value=refuse(reason, "The grant is gone")
        )

        with pytest.raises(ConnectionRevokedError, match="The grant is gone"):
            await credentials.oauth.lease_token(HOLDER, "default")

    async def test_reports_a_proxys_access_required_refusal_as_an_account_to_connect_again(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.post("/proxy/oauth/token").mock(
            return_value=refuse("access_required", "The work waits on alice's human")
        )

        with pytest.raises(AccessRequiredError) as caught:
            await credentials.oauth.lease_token(HOLDER, "default")

        assert (caught.value.provider, caught.value.reason) == (
            "google",
            "The work waits on alice's human",
        )

    async def test_returns_the_tokens_the_proxy_hands_back_to_revoke(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        revoke = {"tokens": {"default": {"accessToken": "a"}}, "keepShared": True}
        router.post("/proxy/oauth/release").respond(
            json={"status": "released", "revoke": revoke}
        )
        revoking = router.post("/proxy/oauth/revoke").respond(
            json={"revoke": None, "holders": [{"requester": "alice", "id": "t-1"}]}
        )
        expected = TokenRevocation(
            tokens={"default": Tokens(access_token="a")}, keep_shared=True
        )

        assert await credentials.oauth.release(HOLDER) == ReleasedHolder(
            status="released", revoke=expected
        )
        assert await credentials.oauth.revoke(
            "google", "ada@example.com"
        ) == RevokedGrant(
            revoke=None, holders=[ConnectionHolder(requester="alice", id="t-1")]
        )

        assert json.loads(revoking.calls.last.request.content) == {
            "provider": "google",
            "principal": "ada@example.com",
        }

    async def test_tells_a_release_the_relay_still_holds_open(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        router.post("/proxy/oauth/release").respond(json={"status": "open"})

        assert await credentials.oauth.release(HOLDER) == HeldOpen(status="open")

    async def test_lists_the_open_grants_of_a_provider(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        holders = [{"principal": "ada@example.com", "requester": "alice", "id": "s-1"}]
        route = router.get(
            "/api/credentials/oauth/holders", params={"provider": "google"}
        ).respond(json={"data": holders})

        grants = await credentials.oauth.list_holders("google")

        assert grants == [
            ConnectionGrant(requester="alice", id="s-1", principal="ada@example.com")
        ]
        assert route.called

    async def test_reports_a_lost_grant_and_an_accounts_revocation_to_the_api(
        self, router: respx.MockRouter, credentials: RemoteCredentials
    ) -> None:
        holders = [{"requester": "alice", "id": "t-1"}]
        lost = router.post("/api/credentials/oauth/grants/lost").respond(
            json={"data": {"principal": "ada", "holders": holders}}
        )
        revoked = router.post("/api/credentials/oauth/accounts/revoke").respond(
            json={"data": {"revoked": [{"principal": "ada", "holders": holders}]}}
        )
        expected = [ConnectionHolder(requester="alice", id="t-1")]

        assert await credentials.oauth.report_lost(HOLDER, "Gone") == ClosedGrant(
            principal="ada", holders=expected
        )
        assert await credentials.oauth.revoke_account(
            "google", AccountRevocation(id="acme", reason="Uninstalled")
        ) == [ClosedGrant(principal="ada", holders=expected)]

        assert json.loads(lost.calls.last.request.content) == {
            **HOLDER_BODY,
            "reason": "Gone",
        }
        assert json.loads(revoked.calls.last.request.content) == {
            "provider": "google",
            "id": "acme",
            "reason": "Uninstalled",
        }
