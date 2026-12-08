import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Unpack

import httpx
import respx

from agentjam import (
    ActionRequest,
    Agent,
    Artifact,
    ConnectOptions,
    Cron,
    DeclaredConnection,
    Delegate,
    DelegatePicker,
    IncomingTask,
    OAuthConnection,
    OutgoingTask,
    ProposalAction,
    Schedule,
    Skill,
)
from agentjam._connections import CredentialSource
from agentjam._types import ActionOrigin
from agentjam.google import google_connection
from tests.helpers import construct_id_token, launch
from tests.scripted_relay import ScriptedRelay

GMAIL = "https://www.googleapis.com/auth/gmail.readonly"

CALENDAR = "https://www.googleapis.com/auth/calendar.readonly"

REVOKE_URL = "https://oauth2.googleapis.com/revoke"

DAILY = Cron(expression="0 9 * * *")

IDENTITY = construct_id_token({"sub": "1234"})

HEARING_TIMEOUT = 1


class FakeGoogle:
    """Google's token and revocation endpoints, answering with `answer`, which tests swap, and recording each request."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.answer: Callable[[httpx.Request], httpx.Response] = self.answer_google

    def answer_google(self, request: httpx.Request) -> httpx.Response:
        if str(request.url) == REVOKE_URL:
            return httpx.Response(200)

        return httpx.Response(
            200,
            json={"access_token": "access-1", "expires_in": 3600, "id_token": IDENTITY},
        )

    def respond(self, body: dict[str, Any], status: int = 200) -> None:
        self.answer = lambda _: httpx.Response(
            status, json={"id_token": IDENTITY, **body}
        )

    def grant_only(self, scope: str) -> None:
        self.respond({"access_token": "access-1", "expires_in": 3600, "scope": scope})

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)

        return self.answer(request)

    def count_revocations(self) -> int:
        return sum(str(request.url) == REVOKE_URL for request in self.requests)


@contextmanager
def mock_google() -> Iterator[FakeGoogle]:
    fake = FakeGoogle()

    with respx.mock(assert_all_called=False) as router:
        router.route().mock(side_effect=fake.handle)
        yield fake


def construct_google(
    scopes: list[str] | None = None, *, revoke_on_end: bool = False
) -> OAuthConnection:
    return google_connection(
        scopes=scopes or [GMAIL],
        client_id="client-id",
        client_secret="client-secret",
        redirect_uri="https://executor.example/oauth/callback",
        revoke_on_end=revoke_on_end,
    )


def construct_inbox_skill(source: DeclaredConnection, **fields: Any) -> Skill[Any, Any]:
    return Skill(
        name="inbox",
        description="Summarizes your inbox",
        connections=[source],
        **fields,
    )


def read_url(request: ActionRequest) -> httpx.URL:
    assert request.actions, "Expected an action"

    return httpx.URL(request.actions[0].url)


def approve(request: ActionRequest, query: str = "code=code-1") -> str:
    """Returns the callback URL Google redirects the human to after they open the request's link."""
    return f"/oauth/callback?{query}&state={read_url(request).params['state']}"


def read_text(artifacts: list[Artifact]) -> str | None:
    return getattr(artifacts[0], "text", None) if artifacts else None


def construct_copy(
    action: ProposalAction, requester: str, reason: str | None = None
) -> ProposalAction:
    """Returns the copy of the "inbox" task's Google action that `requester` delegated, taking its task id from `action`."""
    task_id = action.origin.task_id if action.origin is not None else ""
    origin = ActionOrigin(requester=requester, task_id=task_id, executor="inbox")

    return ProposalAction(
        kind="oauth", provider="google", url=action.url, origin=origin, reason=reason
    )


def construct_reader(
    google: CredentialSource,
) -> Callable[[IncomingTask, Agent], Awaitable[str]]:
    """Returns a task handler that answers with the token `google` hands the task."""

    async def read_token(task: IncomingTask, agent: Agent) -> str:
        return f"Token {await task.credentials(google)}"

    return read_token


@dataclass
class Setup:
    relay: ScriptedRelay
    google: OAuthConnection
    requester: Agent
    requests: list[ActionRequest]
    heard: asyncio.Queue[ActionRequest]
    started: list[IncomingTask] = field(default_factory=list)
    """The tasks a "planner" that `delegate()` added started."""

    async def next(self) -> ActionRequest:
        """Returns the next action request alice's human hears, in the order they arrive."""
        async with asyncio.timeout(HEARING_TIMEOUT):
            return await self.heard.get()

    async def schedule(self, cron: Cron = DAILY) -> Schedule:
        """Schedules the "digest" skill of the "planner" that `delegate()` added."""
        return await self.requester.schedule(
            "planner", "Daily digest", skill="digest", cron=cron
        )


async def setup(
    google: OAuthConnection | None = None, **executor: Unpack[ConnectOptions]
) -> Setup:
    """Connects an "inbox" executor whose skill needs Google, and an "alice" that hears what her human must do."""
    relay = ScriptedRelay()
    connection = google or construct_google()
    options = ConnectOptions(
        skills=[construct_inbox_skill(connection)],
        on_task=construct_reader(connection),
    )
    await launch("inbox", network=relay, **(options | executor))

    requests: list[ActionRequest] = []
    heard: asyncio.Queue[ActionRequest] = asyncio.Queue()

    def hear(request: ActionRequest, agent: Agent) -> None:
        requests.append(request)
        heard.put_nowait(request)

    requester = await launch("alice", network=relay, on_action_required=hear)

    return Setup(relay, connection, requester, requests, heard)


def construct_digest(
    agent: str = "inbox",
    skill: str = "inbox",
    *,
    delegates: list[Delegate] | DelegatePicker | None = None,
    **fields: Any,
) -> Skill[Any, Any]:
    return Skill(
        name="digest",
        description="Digests your day",
        delegates=delegates or [Delegate(agent=agent, skill=skill)],
        **fields,
    )


def relay_to(agent: str, skill: str) -> Callable[[IncomingTask, Agent], Any]:
    async def relay(task: IncomingTask, launched: Agent) -> str | None:
        delegated = await launched.propose(agent, task.text, skill=skill)

        return read_text(await delegated.result())

    return relay


async def delegate(
    google: OAuthConnection | None = None,
    to: str = "inbox",
    **planner: Unpack[ConnectOptions],
) -> Setup:
    """Adds a "planner" whose "digest" skill always hands each run off to the "inbox" skill of `to`."""
    started = await setup(google)
    handoff = relay_to("inbox", "inbox")

    async def perform(task: IncomingTask, agent: Agent) -> Any:
        started.started.append(task)

        return await handoff(task, agent)

    options = ConnectOptions(skills=[construct_digest(to)], on_task=perform)
    await launch("planner", network=started.relay, **(options | planner))

    return started


async def chain(
    google: OAuthConnection | None = None,
    delegates: DelegatePicker | None = None,
) -> Setup:
    """Adds a "planner" whose "digest" skill hands off to a "router", whose "route" skill hands off to "inbox"."""
    started = await setup(google)
    route = Skill(
        name="route",
        description="Routes your mail",
        delegates=delegates or [Delegate(agent="inbox", skill="inbox")],
    )
    await launch(
        "router",
        network=started.relay,
        skills=[route],
        on_task=relay_to("inbox", "inbox"),
    )

    await launch(
        "planner",
        network=started.relay,
        skills=[construct_digest("router", "route")],
        on_task=relay_to("router", "route"),
    )

    return started


async def propose_inbox(requester: Agent) -> OutgoingTask:
    return await requester.propose("inbox", "Summarize", skill="inbox")


async def schedule_inbox(requester: Agent) -> Schedule:
    return await requester.schedule("inbox", "Daily summary", skill="inbox", cron=DAILY)


async def take_run(runs: AsyncIterator[OutgoingTask]) -> OutgoingTask:
    async for run in runs:
        return run

    raise AssertionError("Expected a run")


async def read_run(runs: AsyncIterator[OutgoingTask]) -> list[Artifact]:
    return await (await take_run(runs)).result()


def await_first_run(schedule: Schedule) -> asyncio.Task[OutgoingTask]:
    """Starts reading the schedule's runs at once, so its first run is yielded rather than handed to `on_run`."""
    return asyncio.create_task(take_run(schedule.runs()))


def read_first_run(schedule: Schedule) -> asyncio.Task[list[Artifact]]:
    """Starts reading the schedule's runs at once, resolving with the first run's result."""
    return asyncio.create_task(read_run(schedule.runs()))
