import asyncio
import re
from collections.abc import Iterator
from dataclasses import dataclass
from typing import cast

import httpx
import pytest
import respx

from agentjam import (
    Account,
    AccountSelection,
    ActionRequest,
    Agent,
    AgentJamError,
    AnyOfAccount,
    AnyOfConnection,
    AnyOfCredentials,
    AnyOfOption,
    AuthorizeRequest,
    ConnectionCard,
    ConnectionEvent,
    ConnectionGrant,
    ConnectionHolder,
    ConnectionOptionCard,
    ConnectionRevokedError,
    IncomingTask,
    MemoryRelay,
    OAuthConnection,
    OAuthPresetOptions,
    Relay,
    Skill,
    SourceResponse,
    any_of_connections,
)
from agentjam._connections import ConnectionReady, ConnectionRevoked
from agentjam._oauth_callbacks import receive_oauth_callback
from agentjam.google import google_connection
from agentjam.microsoft import microsoft_connection
from tests.bound_grants import BoundGrants
from tests.helpers import construct_id_token, launch, list_texts, wait_until
from tests.scripted_relay import ScriptedRelay
from tests.sources import ConnectedSource

PRINCIPAL = "alice@example.com"

PERSONAL_ADDRESS = "alice@gmail.com"

PERSONAL = Account(id="1", name=PERSONAL_ADDRESS)

WORK_ADDRESS = "alice@contoso.com"

WORK = Account(id="tenant-1.user-1", name=WORK_ADDRESS)

SECOND_GMAIL_ADDRESS = "alice.work@gmail.com"

SECOND_GMAIL = Account(id="2", name=SECOND_GMAIL_ADDRESS)

UNCONNECTED_ADDRESS = "bob@corp.example"

GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"

GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify"

GOOGLE_LOGO = '<path fill="#4285F4"'

MICROSOFT_LOGO = '<path fill="#F25022"'


@dataclass
class Started:
    email: AnyOfConnection
    gmail: OAuthConnection
    outlook: OAuthConnection
    events: list[ConnectionEvent]
    grants: BoundGrants


@dataclass
class Inbox:
    started: Started
    requester: Agent
    request: asyncio.Future[ActionRequest]
    requests: list[ActionRequest]


def construct_grant(id: str) -> ConnectionGrant:
    return ConnectionGrant(requester="planner", id=id, principal=PRINCIPAL)


def select_account(selection: AccountSelection) -> str | None:
    return selection.input.get("account") if isinstance(selection.input, dict) else None


def setup(
    *,
    select: bool = False,
    gmail_label: str = "Gmail",
    outlook_icon: str | None = None,
) -> Started:
    client: OAuthPresetOptions = {
        "client_id": "client-id",
        "client_secret": "client-secret",
        "redirect_uri": "https://executor.example/oauth/callback",
    }
    gmail = google_connection(scopes=[GMAIL_MODIFY], **client)
    outlook = microsoft_connection(scopes=["Mail.ReadWrite"], **client)
    email = any_of_connections(
        provider="email",
        label="email account",
        options={
            "gmail": AnyOfOption(connection=gmail, label=gmail_label),
            "outlook": AnyOfOption(
                connection=outlook, label="Outlook", icon=outlook_icon
            ),
        },
        select=select_account if select else None,
    )
    grants = BoundGrants(principal=PRINCIPAL)
    grants.bind(email)
    events: list[ConnectionEvent] = []
    email.watch(events.append)

    return Started(email, gmail, outlook, events, grants)


def read_state(url: str | None) -> str:
    return httpx.URL(url or "").params["state"]


@dataclass(frozen=True)
class Page:
    """A chooser response as the human's browser sees it."""

    status: int
    body: str
    location: str


def read_page(response: SourceResponse | None) -> Page:
    assert response is not None, "Expected the chooser to answer"
    headers = response.headers or {}

    return Page(response.status, response.body or "", headers.get("location", ""))


async def open_chooser(email: AnyOfConnection, url: str | None, **params: str) -> Page:
    """Opens the chooser at `url` with `params`, as the human's browser would."""
    opened = httpx.URL(url or "").copy_merge_params(params)

    return read_page(await email.respond(opened))


def list_buttons(body: str) -> list[tuple[str | None, str]]:
    """The buttons a chooser page lists, as the option each links to and the markup inside each."""
    return [
        (httpx.URL(href.replace("&amp;", "&")).params.get("option"), inner)
        for href, inner in re.findall(
            r'<a class="option" href="([^"]*)">(.*?)</a>', body
        )
    ]


async def connect_through(
    started: Started, grant: ConnectionGrant, option: str
) -> None:
    """Connects an account through `option` from the chooser for `grant`, which naming no connected account opens."""
    chooser = await started.email.authorize(
        grant, AuthorizeRequest(account="unconnected")
    )
    redirect = await open_chooser(started.email, chooser, option=option, connect="1")
    state = read_state(redirect.location)

    await receive_oauth_callback(
        [started.email, started.gmail, started.outlook],
        f"/oauth/callback?code=code-1&state={state}",
    )


async def launch_inbox(network: Relay | None = None) -> Inbox:
    """Connects an "inbox" executor whose skill needs an email account, and an "alice" that hears what her human must do."""
    started = setup()
    relay = network or ScriptedRelay()
    request: asyncio.Future[ActionRequest] = asyncio.get_running_loop().create_future()
    requests: list[ActionRequest] = []

    def hear(heard: ActionRequest, agent: Agent) -> None:
        requests.append(heard)
        if not request.done():
            request.set_result(heard)

    async def perform(task: IncomingTask, agent: Agent) -> str:
        credentials = await task.credentials(started.email)
        name = credentials.account.name if credentials.account else None

        return f"{credentials.option} {name} {credentials.token}"

    await launch(
        "inbox",
        network=relay,
        skills=[
            Skill(
                name="triage",
                description="Triages your email",
                connections=[started.email],
            )
        ],
        on_task=perform,
    )
    requester = await launch(
        "alice",
        network=relay,
        on_action_required=hear,
    )

    return Inbox(started, requester, request, requests)


async def choose(started: Started, url: str | None, **params: str) -> None:
    """Picks `params` on the chooser at `url`, then completes the consent it redirects to, if any."""
    page = await open_chooser(started.email, url, **params)
    if not page.location:
        return

    await receive_oauth_callback(
        [started.email, started.gmail, started.outlook],
        f"/oauth/callback?code=code-1&state={read_state(page.location)}",
    )


@pytest.fixture(autouse=True)
def providers() -> Iterator[list[tuple[str, str]]]:
    """Answers each provider's token endpoint with a token for alice's account there, or for the next Google
    account `(id, address)` a test queues on the yielded list."""
    google_accounts: list[tuple[str, str]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        if str(request.url) == GOOGLE_TOKEN_URL:
            account_id, address = (
                google_accounts.pop(0)
                if google_accounts
                else (PERSONAL.id, PERSONAL_ADDRESS)
            )
            identity = construct_id_token({"sub": account_id, "email": address})

            return httpx.Response(
                200,
                json={
                    "access_token": "access-gmail",
                    "refresh_token": "refresh-gmail",
                    "expires_in": 3600,
                    "scope": GMAIL_MODIFY,
                    "id_token": identity,
                },
            )

        identity = construct_id_token(
            {"tid": "tenant-1", "oid": "user-1", "preferred_username": WORK_ADDRESS}
        )

        return httpx.Response(
            200,
            json={
                "access_token": "access-outlook",
                "refresh_token": "refresh-outlook",
                "expires_in": 3600,
                "scope": "https://graph.microsoft.com/Mail.ReadWrite",
                "id_token": identity,
            },
        )

    with respx.mock(assert_all_called=False) as router:
        router.route().mock(side_effect=answer)
        yield google_accounts


async def test_offers_a_human_with_no_account_a_way_to_connect_one_through_each_option() -> (
    None
):
    started = setup()

    chooser = await started.email.authorize(construct_grant("task-1"))
    page = await open_chooser(started.email, chooser)

    assert httpx.URL(chooser or "").host == "executor.example"
    assert "Choose the email account this task uses" in page.body
    assert "Connect a Gmail account" in page.body
    assert "Connect an Outlook account" in page.body


async def test_offers_to_connect_another_account_only_through_an_option_the_human_has_one_of(
    providers: list[tuple[str, str]],
) -> None:
    started = setup()
    await connect_through(started, construct_grant("task-1"), "gmail")
    providers.append((SECOND_GMAIL.id, SECOND_GMAIL_ADDRESS))
    await connect_through(started, construct_grant("task-2"), "gmail")

    page = await open_chooser(
        started.email, await started.email.authorize(construct_grant("task-3"))
    )

    assert "Connect another Gmail account" in page.body
    assert "Connect an Outlook account" in page.body


async def test_draws_each_options_provider_logo_beside_its_buttons() -> None:
    started = setup()
    await connect_through(started, construct_grant("task-1"), "gmail")
    await connect_through(started, construct_grant("task-2"), "outlook")

    page = await open_chooser(
        started.email, await started.email.authorize(construct_grant("task-3"))
    )
    buttons = list_buttons(page.body)

    assert [option for option, _ in buttons] == ["gmail", "outlook", "gmail", "outlook"]
    for option, inner in buttons:
        drawn, other = (
            (GOOGLE_LOGO, MICROSOFT_LOGO)
            if option == "gmail"
            else (MICROSOFT_LOGO, GOOGLE_LOGO)
        )
        assert drawn in inner
        assert other not in inner

    assert (
        f'<span>{PERSONAL_ADDRESS}</span><span class="caption">Gmail</span>'
        in buttons[0][1]
    )
    assert (
        f'<span>{WORK_ADDRESS}</span><span class="caption">Outlook</span>'
        in buttons[1][1]
    )
    assert "<span>Connect another Outlook account</span>" in buttons[3][1]


async def test_draws_the_icon_an_option_is_given_instead_of_its_connections() -> None:
    icon = '<svg viewBox="0 0 1 1"><circle r="1"/></svg>'
    started = setup(outlook_icon=icon)

    page = await open_chooser(
        started.email, await started.email.authorize(construct_grant("task-1"))
    )
    [(_, gmail), (_, outlook)] = list_buttons(page.body)

    assert GOOGLE_LOGO in gmail
    assert f'<span class="icon" aria-hidden="true">{icon}</span>' in outlook
    assert MICROSOFT_LOGO not in outlook


async def test_escapes_the_labels_it_shows() -> None:
    started = setup(gmail_label='Gmail "<b>personal</b>"')
    await connect_through(started, construct_grant("task-1"), "gmail")
    await connect_through(started, construct_grant("task-2"), "outlook")

    page = await open_chooser(
        started.email, await started.email.authorize(construct_grant("task-3"))
    )

    assert "<b>" not in page.body
    assert (
        '<span class="caption">Gmail &quot;&lt;b&gt;personal&lt;/b&gt;&quot;</span>'
        in page.body
    )
    assert (
        "<span>Connect another Gmail &quot;&lt;b&gt;personal&lt;/b&gt;&quot; account</span>"
        in page.body
    )


async def test_sends_the_human_to_the_consent_page_of_the_option_they_pick() -> None:
    started = setup()
    chooser = await started.email.authorize(construct_grant("task-1"))

    redirect = await open_chooser(started.email, chooser, option="outlook", connect="1")

    assert redirect.status == 302
    assert httpx.URL(redirect.location).host == "login.microsoftonline.com"


async def test_tells_watchers_the_work_is_ready_under_its_own_provider_naming_the_options() -> (
    None
):
    started = setup()
    grant = construct_grant("task-1")

    await connect_through(started, grant, "outlook")

    assert started.events[-1] == ConnectionReady(
        provider="email", grant=grant, account=WORK, via="microsoft"
    )


async def test_hands_the_work_the_option_account_and_token_it_uses() -> None:
    started = setup()
    grant = construct_grant("task-1")

    await connect_through(started, grant, "outlook")

    assert await started.email.credentials(grant) == AnyOfCredentials(
        option="outlook", account=WORK, token="access-outlook"
    )
    assert await started.email.token(grant) == "access-outlook"


async def test_reads_the_option_and_account_of_work_the_relay_handed_anothers_grants_to_once_the_first_is_released() -> (
    None
):
    started = setup()
    grant = construct_grant("task-1")
    subscription = ConnectionHolder(requester="planner", id="task-1:subscription")
    await connect_through(started, grant, "outlook")

    started.grants.book.hand_over(grant, subscription)
    await started.email.release(grant)

    assert await started.email.credentials(subscription) == AnyOfCredentials(
        option="outlook", account=WORK, token="access-outlook"
    )


async def test_refuses_credentials_to_work_that_isnt_pinned_to_an_account() -> None:
    started = setup()

    with pytest.raises(ConnectionRevokedError):
        await started.email.credentials(construct_grant("task-1"))


async def test_pins_work_to_the_humans_only_account_whichever_option_holds_it_without_asking() -> (
    None
):
    started = setup()
    await connect_through(started, construct_grant("task-1"), "gmail")

    assert await started.email.authorize(construct_grant("task-2")) is None

    credentials = await started.email.credentials(construct_grant("task-2"))

    assert (credentials.option, credentials.account) == ("gmail", PERSONAL)


async def test_lists_the_accounts_of_every_option_for_a_human_with_several_to_choose_from() -> (
    None
):
    started = setup()
    await connect_through(started, construct_grant("task-1"), "gmail")
    await connect_through(started, construct_grant("task-2"), "outlook")
    grant = construct_grant("task-3")

    page = await open_chooser(started.email, await started.email.authorize(grant))

    assert PERSONAL_ADDRESS in page.body
    assert WORK_ADDRESS in page.body
    assert await started.email.accounts(grant) == [
        AnyOfAccount(option="gmail", account=PERSONAL, covers=True),
        AnyOfAccount(option="outlook", account=WORK, covers=True),
    ]


async def test_pins_the_work_to_the_account_the_human_picks_from_either_option() -> (
    None
):
    started = setup()
    await connect_through(started, construct_grant("task-1"), "gmail")
    await connect_through(started, construct_grant("task-2"), "outlook")
    grant = construct_grant("task-3")
    chooser = await started.email.authorize(grant)

    await open_chooser(started.email, chooser, option="outlook", account=WORK.id)

    assert started.events[-1] == ConnectionReady(
        provider="email", grant=grant, account=WORK, via="microsoft"
    )
    assert (await started.email.credentials(grant)).option == "outlook"


async def test_pins_the_work_to_the_account_the_proposal_names_through_whichever_option_holds_it() -> (
    None
):
    started = setup(select=True)
    await connect_through(started, construct_grant("task-1"), "gmail")
    await connect_through(started, construct_grant("task-2"), "outlook")

    request = AuthorizeRequest(input={"account": WORK_ADDRESS})

    assert await started.email.authorize(construct_grant("task-3"), request) is None

    credentials = await started.email.credentials(construct_grant("task-3"))

    assert (credentials.option, credentials.account) == ("outlook", WORK)


class TestProposalNamingAnOption:
    async def test_pins_the_work_to_the_humans_only_account_of_the_option(
        self,
    ) -> None:
        started = setup(select=True)
        await connect_through(started, construct_grant("task-1"), "gmail")
        await connect_through(started, construct_grant("task-2"), "outlook")

        request = AuthorizeRequest(input={"account": "Outlook"})

        assert await started.email.authorize(construct_grant("task-3"), request) is None

        credentials = await started.email.credentials(construct_grant("task-3"))

        assert (credentials.option, credentials.account) == ("outlook", WORK)

    async def test_sends_a_human_with_no_account_of_the_option_straight_to_its_consent_page(
        self,
    ) -> None:
        started = setup()
        await connect_through(started, construct_grant("task-1"), "gmail")
        grant = construct_grant("task-2")

        url = await started.email.authorize(grant, AuthorizeRequest(account="outlook"))
        await receive_oauth_callback(
            [started.email, started.gmail, started.outlook],
            f"/oauth/callback?code=code-1&state={read_state(url)}",
        )

        assert httpx.URL(url or "").host == "login.microsoftonline.com"

        credentials = await started.email.credentials(grant)

        assert (credentials.option, credentials.account) == ("outlook", WORK)

    async def test_narrows_the_chooser_to_the_option_for_a_human_with_several_accounts_of_it(
        self, providers: list[tuple[str, str]]
    ) -> None:
        started = setup()
        await connect_through(started, construct_grant("task-1"), "gmail")
        providers.append((SECOND_GMAIL.id, SECOND_GMAIL_ADDRESS))
        await connect_through(started, construct_grant("task-2"), "gmail")
        await connect_through(started, construct_grant("task-3"), "outlook")

        page = await open_chooser(
            started.email,
            await started.email.authorize(
                construct_grant("task-4"), AuthorizeRequest(account="gmail")
            ),
        )
        buttons = list_buttons(page.body)

        assert "<h1>Choose the Gmail account this task uses</h1>" in page.body
        assert [option for option, _ in buttons] == ["gmail", "gmail", "gmail"]
        assert PERSONAL_ADDRESS in page.body
        assert SECOND_GMAIL_ADDRESS in page.body
        assert WORK_ADDRESS not in page.body
        assert "<span>Connect another Gmail account</span>" in buttons[2][1]

    async def test_prefers_a_connected_account_named_like_the_option(
        self, providers: list[tuple[str, str]]
    ) -> None:
        started = setup()
        address = "alice.outlook@gmail.com"
        await connect_through(started, construct_grant("task-1"), "outlook")
        providers.append(("outlook", address))
        await connect_through(started, construct_grant("task-2"), "gmail")

        request = AuthorizeRequest(account="outlook")

        assert await started.email.authorize(construct_grant("task-3"), request) is None

        credentials = await started.email.credentials(construct_grant("task-3"))

        assert (credentials.option, credentials.account) == (
            "gmail",
            Account(id="outlook", name=address),
        )


class TestProposalNamingAnUnconnectedAddress:
    async def test_leads_the_chooser_with_connecting_the_address_through_each_option(
        self,
    ) -> None:
        started = setup()
        await connect_through(started, construct_grant("task-1"), "gmail")

        page = await open_chooser(
            started.email,
            await started.email.authorize(
                construct_grant("task-2"), AuthorizeRequest(account=UNCONNECTED_ADDRESS)
            ),
        )
        buttons = list_buttons(page.body)

        assert [option for option, _ in buttons] == ["gmail", "outlook", "gmail"]
        assert (
            f'<span>Connect {UNCONNECTED_ADDRESS}</span><span class="caption">Gmail</span>'
            in buttons[0][1]
        )
        assert (
            f'<span>Connect {UNCONNECTED_ADDRESS}</span><span class="caption">Outlook</span>'
            in buttons[1][1]
        )
        assert f"<span>{PERSONAL_ADDRESS}</span>" in buttons[2][1]

    async def test_suggests_the_address_to_the_provider_the_human_connects_it_through(
        self,
    ) -> None:
        started = setup()
        chooser = await started.email.authorize(
            construct_grant("task-1"), AuthorizeRequest(account=UNCONNECTED_ADDRESS)
        )

        redirect = await open_chooser(
            started.email, chooser, option="outlook", connect="1"
        )

        assert httpx.URL(redirect.location).params["login_hint"] == UNCONNECTED_ADDRESS


async def test_tells_watchers_an_options_revocation_under_its_own_provider() -> None:
    started = setup()
    await connect_through(started, construct_grant("task-1"), "outlook")

    await started.email.revoke(PRINCIPAL, "outlook", account_id=WORK.id)

    revoked = started.events[-1]
    assert isinstance(revoked, ConnectionRevoked)
    assert (revoked.provider, revoked.holders, revoked.account) == (
        "email",
        [ConnectionHolder(requester="planner", id="task-1")],
        WORK,
    )


async def test_leaves_another_connections_chooser_links_to_that_connection(
    providers: list[tuple[str, str]],
) -> None:
    started = setup()
    second_address = "alice.work@gmail.com"
    first = await started.gmail.authorize(construct_grant("task-1"))
    await started.gmail.callback(
        f"/oauth/callback?code=code-1&state={read_state(first)}"
    )
    providers.append(("2", second_address))
    second = await started.gmail.authorize(
        construct_grant("task-2"), AuthorizeRequest(account=second_address)
    )
    await started.gmail.callback(
        f"/oauth/callback?code=code-1&state={read_state(second)}"
    )

    chooser = await started.gmail.authorize(construct_grant("task-3"))
    own = await started.gmail.respond(chooser or "")

    assert own is not None
    assert own.status == 200
    assert await started.email.respond(chooser or "") is None


@pytest.mark.parametrize(
    ("providers", "error"),
    [
        (["google"], "needs at least two options"),
        (["google", "google"], "needs at least two options"),
        (["google", "email"], "can't share its provider"),
    ],
    ids=[
        "a single option",
        "two options with one provider",
        "an option sharing its provider",
    ],
)
def test_refuses_options_that_dont_each_have_their_own_provider(
    providers: list[str], error: str
) -> None:
    options = {
        f"option-{index}": AnyOfOption(
            connection=cast(OAuthConnection, ConnectedSource(provider, [])),
            label=provider,
        )
        for index, provider in enumerate(providers)
    }

    with pytest.raises(AgentJamError, match=error):
        any_of_connections(provider="email", label="email account", options=options)


def test_refuses_an_option_it_cant_run_the_chooser_for() -> None:
    started = setup()
    other = cast(OAuthConnection, ConnectedSource("other", []))

    with pytest.raises(
        AgentJamError, match=r"must come from oauth_connection\(\) or a platform preset"
    ):
        any_of_connections(
            provider="email",
            label="email account",
            options={
                "gmail": AnyOfOption(connection=started.gmail, label="Gmail"),
                "other": AnyOfOption(connection=other, label="Other"),
            },
        )


class TestOnAnAgent:
    async def test_advertises_one_connection_under_its_own_provider_listing_each_options(
        self,
    ) -> None:
        inbox = await launch_inbox()

        [found] = await inbox.requester.find(skill="triage")

        assert found.skills[0].connections == [
            ConnectionCard(
                provider="email",
                scopes={},
                options=[
                    ConnectionOptionCard(
                        provider="google", scopes={"default": [GMAIL_MODIFY]}
                    ),
                    ConnectionOptionCard(
                        provider="microsoft", scopes={"default": ["mail.readwrite"]}
                    ),
                ],
            )
        ]

    async def test_holds_a_task_until_the_human_picks_an_account_then_hands_it_the_option_the_account_is_on(
        self,
    ) -> None:
        inbox = await launch_inbox()
        started = inbox.started

        task = await inbox.requester.propose("inbox", "Triage", skill="triage")
        [action] = (await inbox.request).actions
        redirect = await open_chooser(
            started.email, action.url, option="outlook", connect="1"
        )
        state = read_state(redirect.location)
        await receive_oauth_callback(
            [started.email, started.gmail, started.outlook],
            f"/oauth/callback?code=code-1&state={state}",
        )

        assert (action.kind, action.provider) == ("oauth", "email")
        assert list_texts(await task.result()) == [
            f"outlook {WORK_ADDRESS} access-outlook"
        ]

    async def test_readies_a_task_waiting_on_its_own_chooser_once_its_human_connects_an_account_for_another(
        self,
    ) -> None:
        inbox = await launch_inbox(MemoryRelay(humans={"alice": PRINCIPAL}))

        first, second = await asyncio.gather(
            inbox.requester.propose("inbox", "Triage", skill="triage"),
            inbox.requester.propose("inbox", "Triage again", skill="triage"),
        )
        await wait_until(lambda: len(inbox.requests) == 2)
        await choose(
            inbox.started, inbox.requests[0].actions[0].url, option="gmail", connect="1"
        )

        triaged = [f"gmail {PERSONAL_ADDRESS} access-gmail"]
        assert list_texts(await first.result()) == triaged
        assert list_texts(await second.result()) == triaged

    async def test_leaves_another_humans_task_waiting_on_its_chooser(self) -> None:
        relay = MemoryRelay(humans={"alice": PRINCIPAL, "bob": UNCONNECTED_ADDRESS})
        inbox = await launch_inbox(relay)
        waiting: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        bob = await launch(
            "bob",
            network=relay,
            on_action_required=lambda heard, agent: waiting.set_result(None),
        )

        theirs = await bob.propose("inbox", "Triage", skill="triage")
        await waiting
        mine = await inbox.requester.propose("inbox", "Triage", skill="triage")
        await choose(
            inbox.started,
            (await inbox.request).actions[0].url,
            option="gmail",
            connect="1",
        )
        await mine.result()
        await asyncio.sleep(0.02)

        assert mine.actions == []
        assert [action.provider for action in theirs.actions] == ["email"]

    async def test_refuses_an_option_a_skill_also_declares_directly(self) -> None:
        started = setup()

        with pytest.raises(AgentJamError, match="is an option of an any-of connection"):
            await launch(
                "inbox",
                network=ScriptedRelay(),
                skills=[
                    Skill(
                        name="triage",
                        description="Triages",
                        connections=[started.email],
                    ),
                    Skill(
                        name="send", description="Sends", connections=[started.gmail]
                    ),
                ],
            )
