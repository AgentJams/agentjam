import asyncio
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from datetime import timedelta
from urllib.parse import parse_qsl

import httpx
import pytest
import respx
import time_machine
from pydantic import BaseModel

from agentjam import (
    Account,
    AccountSelection,
    ActionRequest,
    Agent,
    AuthorizeRequest,
    ConnectedAccount,
    ConnectionEvent,
    ConnectionGrant,
    ConnectionHolder,
    ConnectionRevokedError,
    IncomingTask,
    ListedAccount,
    MemoryRelay,
    OAuthConnection,
    OAuthPresetOptions,
    OutgoingTask,
    Skill,
    SourceResponse,
    TaskFailedError,
)
from agentjam._connections import ConnectionReady, ConnectionRevoked
from agentjam._oauth_callbacks import receive_oauth_callback
from agentjam.google import google_connection
from tests.bound_grants import BoundGrants
from tests.helpers import construct_id_token, launch, list_texts, wait_until

GMAIL = "https://www.googleapis.com/auth/gmail.readonly"

CALENDAR = "https://www.googleapis.com/auth/calendar.readonly"

TOKEN_URL = "https://oauth2.googleapis.com/token"

REVOKE_URL = "https://oauth2.googleapis.com/revoke"

PRINCIPAL = "alice@example.com"

PERSONAL_ADDRESS = "alice@gmail.com"

PERSONAL = Account(id="1", name=PERSONAL_ADDRESS)

WORK_ADDRESS = "alice@work.example"

WORK = Account(id="2", name=WORK_ADDRESS)

HOSTILE = Account(id="3", name='<img src=x onerror="alert(1)">@evil.example')

ESCAPED_HOSTILE = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;@evil.example"

GOOGLE_LOGO = '<path fill="#4285F4"'

CONSENTS = {
    "code-personal": (PERSONAL, "access-personal"),
    "code-work": (WORK, "access-work"),
    "code-hostile": (HOSTILE, "access-hostile"),
}
"""The account each authorization code connects, and the access token Google issues for it."""


class Triage(BaseModel):
    account: str


@dataclass
class Started:
    connection: OAuthConnection
    grants: BoundGrants
    events: list[ConnectionEvent]


@dataclass
class Inbox:
    relay: MemoryRelay
    finish: asyncio.Event
    requester: Agent
    requests: list[ActionRequest]


def construct_grant(id: str) -> ConnectionGrant:
    return ConnectionGrant(requester="planner", id=id, principal=PRINCIPAL)


def select_account(selection: AccountSelection) -> str | None:
    return selection.input.get("account") if isinstance(selection.input, dict) else None


def setup(
    *,
    scopes: list[str] | None = None,
    select: bool = False,
    grants: BoundGrants | None = None,
    label: str | None = None,
    icon: str | None = None,
) -> Started:
    grants = grants or BoundGrants(principal=PRINCIPAL)
    options: OAuthPresetOptions = {
        "client_id": "client-id",
        "client_secret": "client-secret",
        "redirect_uri": "https://executor.example/oauth/callback",
        **({"select": select_account} if select else {}),
        **({"label": label} if label is not None else {}),
        **({"icon": icon} if icon is not None else {}),
    }
    connection = grants.bind(google_connection(scopes=scopes or [GMAIL], **options))
    events: list[ConnectionEvent] = []
    connection.watch(events.append)

    return Started(connection, grants, events)


def read_state(url: str | None) -> str:
    assert url is not None, "Expected a link"

    return httpx.URL(url).params["state"]


def construct_callback(url: str | None, code: str) -> str:
    return f"/oauth/callback?code={code}&state={read_state(url)}"


async def connect(
    connection: OAuthConnection, grant: ConnectionGrant, code: str
) -> ConnectionGrant:
    """Connects the account `code` names for `grant` through the link `authorize` returns."""
    url = await connection.authorize(grant)

    return await connection.callback(construct_callback(url, code))


@dataclass(frozen=True)
class Page:
    """A chooser response as the human's browser sees it."""

    status: int
    body: str
    headers: Mapping[str, str]

    @property
    def location(self) -> str:
        return self.headers.get("location", "")


def read_page(response: SourceResponse | None) -> Page:
    assert response is not None, "Expected the chooser to answer"

    return Page(response.status, response.body or "", response.headers or {})


async def open_chooser(
    connection: OAuthConnection, url: str | None, **params: str
) -> Page:
    """Opens the chooser at `url` with `params`, as the human's browser would."""
    opened = httpx.URL(url or "").copy_merge_params(params)

    return read_page(await connection.respond(opened))


async def connect_both(connection: OAuthConnection, code: str = "code-work") -> None:
    """Connects both of alice's accounts, each for its own task, the second the one `code` names."""
    await connect(connection, construct_grant("task-personal"), "code-personal")
    url = await connection.authorize(
        construct_grant("task-work"), AuthorizeRequest(account=CONSENTS[code][0].name)
    )
    await connection.callback(construct_callback(url, code))


async def launch_inbox(connection: OAuthConnection) -> Inbox:
    """Launches an "inbox" executor whose tasks hold a token for the account their input names until `finish` is set."""
    relay = MemoryRelay()
    finish = asyncio.Event()
    requests: list[ActionRequest] = []

    async def perform(task: IncomingTask, agent: Agent) -> str:
        token = await task.credentials(connection)
        await finish.wait()

        return f"Token {token}"

    await launch(
        "inbox",
        network=relay,
        skills=[
            Skill(
                name="triage",
                description="Triages your email",
                input=Triage,
                connections=[connection],
            )
        ],
        on_task=perform,
    )
    requester = await launch(
        "alice",
        network=relay,
        on_action_required=lambda request, agent: requests.append(request),
    )

    return Inbox(relay, finish, requester, requests)


async def propose(
    inbox: Inbox, connection: OAuthConnection, account: str, code: str
) -> OutgoingTask:
    """Proposes a task that uses `account`, connecting it with `code` at the link its human is sent."""
    task = await inbox.requester.propose(
        "inbox", "Triage", skill="triage", input={"account": account}
    )
    await wait_until(
        lambda: bool(inbox.requests) and inbox.requests[-1].proposal_id == task.id
    )
    await connection.callback(
        construct_callback(inbox.requests[-1].actions[0].url, code)
    )

    return task


@pytest.fixture(autouse=True)
def google() -> Iterator[None]:
    def answer(request: httpx.Request) -> httpx.Response:
        if str(request.url) == REVOKE_URL:
            return httpx.Response(200)

        code = dict(parse_qsl(request.content.decode())).get("code", "")
        account, token = CONSENTS.get(code, CONSENTS["code-personal"])
        identity = construct_id_token({"sub": account.id, "email": account.name or ""})

        return httpx.Response(
            200,
            json={
                "access_token": token,
                "refresh_token": f"refresh-{account.id}",
                "expires_in": 3600,
                "scope": f"{GMAIL} {CALENDAR}",
                "id_token": identity,
            },
        )

    with respx.mock(assert_all_called=False) as router:
        router.route(url__startswith="https://oauth2.googleapis.com/").mock(
            side_effect=answer
        )
        yield


async def test_keeps_a_second_account_beside_the_first_each_task_using_the_account_it_connected() -> (
    None
):
    started = setup()

    await connect_both(started.connection)

    assert await started.connection.accounts(construct_grant("any")) == [
        ListedAccount(account=PERSONAL, covers=True),
        ListedAccount(account=WORK, covers=True),
    ]
    assert (
        await started.connection.token(construct_grant("task-personal"))
        == "access-personal"
    )
    assert await started.connection.token(construct_grant("task-work")) == "access-work"
    assert await started.connection.account(construct_grant("task-work")) == WORK


async def test_pins_a_proposal_to_the_humans_only_account_without_asking() -> None:
    started = setup()
    await connect(started.connection, construct_grant("task-1"), "code-personal")

    assert await started.connection.authorize(construct_grant("task-2")) is None
    assert (
        await started.connection.token(construct_grant("task-2")) == "access-personal"
    )


async def test_links_a_human_with_no_account_straight_to_consent_without_a_chooser() -> (
    None
):
    started = setup()

    url = httpx.URL(await started.connection.authorize(construct_grant("task-1")) or "")

    assert url.host == "accounts.google.com"
    assert "login_hint" not in url.params


async def test_widens_the_only_accounts_grant_at_a_link_that_suggests_its_address() -> (
    None
):
    started = setup()
    await connect(started.connection, construct_grant("task-1"), "code-personal")
    wider = setup(scopes=[GMAIL, "https://mail.google.com/"], grants=started.grants)

    url = httpx.URL(await wider.connection.authorize(construct_grant("t")) or "")

    assert url.params["login_hint"] == PERSONAL_ADDRESS
    assert "https://mail.google.com/" in url.params["scope"]


class TestChooser:
    async def test_asks_a_human_with_several_accounts_to_choose_then_pins_the_task_to_the_one_they_pick(
        self,
    ) -> None:
        started = setup()
        await connect_both(started.connection)
        grant = construct_grant("task-3")

        chooser = await started.connection.authorize(grant)
        page = await open_chooser(started.connection, chooser)

        assert httpx.URL(chooser or "").host == "executor.example"
        assert page.status == 200
        assert PERSONAL_ADDRESS in page.body
        assert WORK_ADDRESS in page.body
        assert "Connect another Google account" in page.body

        picked = await open_chooser(
            started.connection, chooser, option="google", account=WORK.id
        )

        assert picked.status == 200
        assert started.events[-1] == ConnectionReady(
            provider="google", grant=grant, account=WORK
        )
        assert await started.connection.token(grant) == "access-work"

    async def test_lists_each_account_as_a_button_beside_googles_logo_captioned_with_the_provider(
        self,
    ) -> None:
        started = setup()
        await connect_both(started.connection)

        page = await open_chooser(
            started.connection,
            await started.connection.authorize(construct_grant("t")),
        )

        assert (
            "<title>Choose the Google account this task uses | AgentJam</title>"
            in page.body
        )
        assert "<h1>Choose the Google account this task uses</h1>" in page.body
        assert (
            f'<span>{PERSONAL_ADDRESS}</span><span class="caption">Google</span>'
            in page.body
        )
        assert (
            f'<span>{WORK_ADDRESS}</span><span class="caption">Google</span>'
            in page.body
        )
        assert page.body.count(GOOGLE_LOGO) == 3
        assert (
            dict(page.headers).items()
            >= {
                "cache-control": "no-store",
                "referrer-policy": "no-referrer",
                "x-content-type-options": "nosniff",
            }.items()
        )

    async def test_captions_an_account_whose_grant_lacks_some_of_the_scopes_as_asking_for_more_access(
        self,
    ) -> None:
        started = setup()
        await connect_both(started.connection)
        wider = setup(scopes=[GMAIL, "https://mail.google.com/"], grants=started.grants)

        chooser = await wider.connection.authorize(construct_grant("t"))
        page = await open_chooser(wider.connection, chooser)

        assert (
            f'<span>{WORK_ADDRESS}</span><span class="caption">Google (asks for more access)</span>'
            in page.body
        )

    async def test_escapes_an_accounts_name_on_the_chooser_and_the_page_saying_its_connected(
        self,
    ) -> None:
        started = setup()
        await connect_both(started.connection, "code-hostile")
        chooser = await started.connection.authorize(construct_grant("t"))

        page = await open_chooser(started.connection, chooser)
        picked = await open_chooser(
            started.connection, chooser, option="google", account=HOSTILE.id
        )

        assert "<img" not in page.body
        assert f"<span>{ESCAPED_HOSTILE}</span>" in page.body
        assert "<img" not in picked.body
        assert (
            f"<h1>You&#39;re all set</h1><p>Your Google account {ESCAPED_HOSTILE} is connected, so you can close this tab.</p>"
            in picked.body
        )

    async def test_names_the_provider_by_the_label_its_given_beside_the_icon_its_given(
        self,
    ) -> None:
        icon = '<svg viewBox="0 0 1 1"><circle r="1"/></svg>'
        started = setup(label="Gmail", icon=icon)
        await connect_both(started.connection)

        page = await open_chooser(
            started.connection,
            await started.connection.authorize(construct_grant("t")),
        )

        assert "<h1>Choose the Gmail account this task uses</h1>" in page.body
        assert (
            f'<span class="icon" aria-hidden="true">{icon}</span><span class="option-text"><span>Connect another Gmail account</span>'
            in page.body
        )
        assert GOOGLE_LOGO not in page.body

    async def test_stops_listing_the_accounts_once_the_task_is_pinned(self) -> None:
        started = setup()
        await connect_both(started.connection)
        chooser = await started.connection.authorize(construct_grant("task-3"))
        await open_chooser(
            started.connection, chooser, option="google", account=WORK.id
        )

        again = await open_chooser(started.connection, chooser)

        assert (
            "<h1>You&#39;re all set</h1><p>This task already uses an account, so you can close this tab.</p>"
            in again.body
        )
        assert PERSONAL_ADDRESS not in again.body

    async def test_refuses_a_link_whose_signature_doesnt_match(self) -> None:
        started = setup()
        await connect_both(started.connection)
        chooser = httpx.URL(
            await started.connection.authorize(construct_grant("t")) or ""
        )
        body, _, signature = chooser.params["state"].partition("~")
        forged = chooser.copy_set_param("state", f"{body}~{signature[1:]}x")

        page = await open_chooser(started.connection, str(forged))

        assert page.status == 400
        assert PERSONAL_ADDRESS not in page.body

    async def test_refuses_a_link_once_it_expired(self) -> None:
        with time_machine.travel("2026-03-02T09:00:00Z", tick=False) as clock:
            started = setup()
            await connect_both(started.connection)
            chooser = await started.connection.authorize(construct_grant("t"))

            clock.shift(timedelta(minutes=61))
            page = await open_chooser(started.connection, chooser)

        assert page.status == 400
        assert (
            "<h1>This link expired</h1><p>Ask for a new link to choose the account this task uses.</p>"
            in page.body
        )

    async def test_sends_the_human_to_consent_for_another_account_at_a_link_that_lets_them_pick_it(
        self,
    ) -> None:
        started = setup()
        await connect_both(started.connection)
        grant = construct_grant("task-3")
        chooser = await started.connection.authorize(grant)

        redirect = await open_chooser(
            started.connection, chooser, option="google", connect="1"
        )
        location = redirect.location

        assert (redirect.status, redirect.body, redirect.headers) == (
            302,
            "",
            {"location": location, "cache-control": "no-store"},
        )
        assert httpx.URL(location).params["prompt"] == "consent select_account"

        await started.connection.callback(construct_callback(location, "code-personal"))

        assert started.events[-1] == ConnectionReady(
            provider="google", grant=grant, account=PERSONAL
        )
        assert await started.connection.token(grant) == "access-personal"

    async def test_is_served_at_the_redirect_uri_through_the_callback_router(
        self,
    ) -> None:
        started = setup()
        await connect_both(started.connection)
        chooser = await started.connection.authorize(construct_grant("task-3"))

        page = read_page(
            await receive_oauth_callback([started.connection], chooser or "")
        )

        assert page.status == 200
        assert WORK_ADDRESS in page.body


class TestNamedAccount:
    async def test_pins_the_proposal_to_the_connected_account_its_input_names(
        self,
    ) -> None:
        started = setup(select=True)
        await connect_both(started.connection)

        request = AuthorizeRequest(input={"account": "ALICE@work.example"})

        assert (
            await started.connection.authorize(construct_grant("task-3"), request)
            is None
        )
        assert (
            await started.connection.token(construct_grant("task-3")) == "access-work"
        )

    async def test_links_straight_to_connecting_a_named_address_that_isnt_connected(
        self,
    ) -> None:
        started = setup()
        await connect(started.connection, construct_grant("task-1"), "code-personal")
        grant = construct_grant("task-2")

        url = await started.connection.authorize(
            grant, AuthorizeRequest(account=WORK_ADDRESS)
        )

        assert httpx.URL(url or "").params["login_hint"] == WORK_ADDRESS

        await started.connection.callback(construct_callback(url, "code-work"))

        assert started.events[-1] == ConnectionReady(
            provider="google", grant=grant, account=WORK
        )
        assert await started.connection.token(grant) == "access-work"
        assert (
            await started.connection.token(construct_grant("task-1"))
            == "access-personal"
        )

    async def test_suggests_a_name_matching_the_provider_as_an_address_since_a_plain_connection_has_no_options(
        self,
    ) -> None:
        started = setup()
        await connect(started.connection, construct_grant("task-1"), "code-personal")

        url = await started.connection.authorize(
            construct_grant("task-2"), AuthorizeRequest(account="google")
        )

        assert httpx.URL(url or "").params["login_hint"] == "google"

    async def test_pins_a_holder_to_the_account_another_holder_uses(self) -> None:
        started = setup()
        await connect_both(started.connection)

        request = AuthorizeRequest(pin_to=construct_grant("task-work"))

        assert (
            await started.connection.authorize(construct_grant("auto-draft"), request)
            is None
        )
        assert (
            await started.connection.token(construct_grant("auto-draft"))
            == "access-work"
        )


class TestRevoking:
    async def test_ends_only_the_work_pinned_to_the_revoked_account(self) -> None:
        started = setup()
        await connect_both(started.connection)

        await started.connection.revoke(PRINCIPAL, WORK.id)

        assert started.events[-1] == ConnectionRevoked(
            provider="google",
            principal=PRINCIPAL,
            requesters=["planner"],
            holders=[ConnectionHolder(requester="planner", id="task-work")],
            reason="The executor removed the connection",
            account=WORK,
        )
        with pytest.raises(ConnectionRevokedError):
            await started.connection.token(construct_grant("task-work"))

        assert (
            await started.connection.token(construct_grant("task-personal"))
            == "access-personal"
        )
        assert await started.connection.accounts(construct_grant("any")) == [
            ListedAccount(account=PERSONAL, covers=True)
        ]

    async def test_revokes_every_account_of_the_human_when_no_account_is_named(
        self,
    ) -> None:
        started = setup()
        await connect_both(started.connection)

        await started.connection.revoke(PRINCIPAL)

        assert [
            event.account
            for event in started.events
            if isinstance(event, ConnectionRevoked)
        ] == [PERSONAL, WORK]
        assert await started.connection.accounts(construct_grant("any")) == []


async def test_ends_only_the_task_pinned_to_a_revoked_account_on_a_memory_relay_and_records_the_account_each_task_connected() -> (
    None
):
    started = setup(select=True)
    inbox = await launch_inbox(started.connection)
    personal_task = await propose(
        inbox, started.connection, PERSONAL_ADDRESS, "code-personal"
    )
    work_task = await propose(inbox, started.connection, WORK_ADDRESS, "code-work")

    await wait_until(
        lambda: (
            inbox.relay.accounts_of("alice", work_task.id)
            == [ConnectedAccount(provider="google", id=WORK.id, name=WORK_ADDRESS)]
        )
    )
    await started.connection.revoke("guest:alice", WORK.id)

    with pytest.raises(TaskFailedError, match="The executor removed the connection"):
        await work_task.result()

    inbox.finish.set()

    assert list_texts(await personal_task.result()) == ["Token access-personal"]
    assert inbox.relay.accounts_of("alice", personal_task.id) == [
        ConnectedAccount(provider="google", id=PERSONAL.id, name=PERSONAL_ADDRESS)
    ]
