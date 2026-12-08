import asyncio
import base64
import contextlib
import inspect
import json
from collections.abc import AsyncIterable, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, TypeVar, Unpack

from agentjam import (
    Agent,
    AgentCard,
    AgentExistsError,
    AgentJamError,
    AgentRating,
    AttachmentSource,
    Connection,
    ConnectOptions,
    CredentialChannel,
    IncomingTask,
    MemoryRelay,
    MessageReply,
    ProfileUpdate,
    Relay,
    SessionEvents,
    SessionOptions,
    Skill,
    SkillCard,
    StoredAgent,
    TaskPage,
    TaskQuery,
    Visibility,
    _cron,
    create,
)
from agentjam._events import ReportedEvent, SourceEvent
from agentjam._inputs import construct_adapter
from agentjam._protocol import DeliveredEnvelope, WatchedSchedule
from agentjam._relay.base import Draft, Receiver, TriggerListing
from agentjam._types import (
    AgentQuery,
    Artifact,
    Cron,
    JsonSchema,
    TextArtifact,
    TriggerEvent,
    TriggerHandler,
)
from agentjam._utils import spawn

T = TypeVar("T")

ComputeNextRun = Callable[[Cron, datetime], datetime | None]

POLL_INTERVAL = 0.005
POLL_ATTEMPTS = 200

launched: list[Agent] = []
"""Every agent `launch()` connected during the running test, which the test's teardown closes."""


class NextRuns:
    """Computes when each schedule runs next, starting a cron's first run right away once `start_right_away()` is called."""

    def __init__(self, compute: ComputeNextRun) -> None:
        self._compute = compute
        self._immediate = False
        self._started: list[Cron] = []

    def __call__(self, cron: Cron, after: datetime) -> datetime | None:
        if not self._immediate or any(cron is each for each in self._started):
            return self._compute(cron, after)

        self._started.append(cron)

        return after

    def start_right_away(self) -> None:
        self._immediate = True


def start_first_runs_right_away() -> None:
    """Starts each schedule's first run on a MemoryRelay as soon as it activates, rather than at its cron's next match."""
    runs = _cron.compute_next_run
    assert isinstance(runs, NextRuns), "conftest wraps compute_next_run in NextRuns"
    runs.start_right_away()


async def flush() -> None:
    for _ in range(10):
        await asyncio.sleep(0)


async def sleep(seconds: float) -> None:
    await asyncio.sleep(seconds)


async def forever() -> None:
    """Waits until cancelled, like work that never finishes on its own."""
    await asyncio.get_running_loop().create_future()


def construct_id_token(claims: dict[str, str]) -> str:
    """Returns an unsigned ID token naming `claims`, as Google's token endpoint issues one."""
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode()

    return f"header.{payload.rstrip('=')}.signature"


def list_texts(artifacts: Sequence[Artifact]) -> list[str]:
    return [each.text for each in artifacts if isinstance(each, TextArtifact)]


async def wait_until(condition: Callable[[], bool]) -> None:
    """Polls `condition` for up to a second until it holds."""
    for _ in range(POLL_ATTEMPTS):
        if condition():
            return

        await asyncio.sleep(POLL_INTERVAL)

    raise AssertionError("The condition never held")


class AnyString:
    """Equals any string, for asserting on generated ids."""

    def __eq__(self, other: object) -> bool:
        return isinstance(other, str)


def card(name: str, skills: list[SkillCard] | None = None) -> AgentCard:
    return AgentCard(name=name, description=f"The {name} agent", skills=skills or [])


def list_card(agent_card: AgentCard) -> AgentCard:
    """Returns a card as `find()` returns it, for an agent nobody has rated yet."""
    return agent_card.model_copy(update={"rating": AgentRating(average=None, count=0)})


async def collect(iterable: AsyncIterable[T]) -> list[T]:
    items: list[T] = []
    await drain(iterable, items)

    return items


async def take_first(iterable: AsyncIterable[T]) -> T | None:
    async for item in iterable:
        return item

    return None


async def drain(iterable: AsyncIterable[T], into: list[T]) -> None:
    """Pushes items into `into` as they arrive, so callers keep them even if iteration raises."""
    async for item in iterable:
        into.append(item)


async def launch(
    name: str,
    *,
    network: Relay | None = None,
    description: str | None = None,
    visibility: Visibility | None = None,
    **options: Unpack[ConnectOptions],
) -> Agent:
    """Creates the agent with its profile, then connects it with the rest of `options`."""
    skills = options.get("skills", [])
    profiles = [skill for skill in skills if isinstance(skill, Skill)]
    assert len(profiles) == len(skills), "launch() creates agents from full Skills"
    handle = await create(
        name,
        description=description,
        skills=profiles,
        visibility=visibility,
        network=network,
    )

    agent = await handle.connect(**options)
    launched.append(agent)

    return agent


async def serve(
    name: str,
    worker: ConnectOptions,
    requester: ConnectOptions | None = None,
    *,
    description: str | None = None,
) -> Agent:
    """Connects `worker` to a fresh relay, along with an "alice" agent, handled by `requester`, to send it requests."""
    network = MemoryRelay()
    await launch(name, network=network, description=description, **worker)

    return await launch("alice", network=network, **(requester or ConnectOptions()))


@dataclass(frozen=True)
class Question:
    """A question a "designer" agent asks its requester about a task."""

    text: str
    attachments: Sequence[AttachmentSource] | None = None


async def ask_requester(
    requester: ConnectOptions, questions: list[Question]
) -> list[MessageReply]:
    """Connects `requester` as "alice" to a fresh relay, where it proposes a task to a "designer" agent that asks it
    `questions` in turn, and returns alice's replies once the task ends.
    """
    network = MemoryRelay()
    replies: list[MessageReply] = []

    async def perform(task: IncomingTask, agent: Agent) -> str:
        for question in questions:
            replies.append(
                await task.send(question.text, attachments=question.attachments)
            )

        return "Done"

    await launch("designer", network=network, on_task=perform)
    alice = await launch("alice", network=network, **requester)
    task = await alice.propose("designer", "Design a logo")
    await task.result()

    return replies


async def connect_alice() -> Agent:
    """Connects "alice" to a fresh relay where a "bob" agent is also connected."""
    network = MemoryRelay()
    await launch("bob", description="Bob", network=network)

    return await launch("alice", network=network)


class ManualConnection:
    def __init__(self, relay: "ManualRelay", name: str) -> None:
        self._relay = relay
        self._name = name

    @property
    def name(self) -> str:
        return self._name

    @property
    def card(self) -> AgentCard:
        return self._relay.store_card(self._name, ProfileUpdate())

    @property
    def claim_url(self) -> str | None:
        return None

    @property
    def payouts_url(self) -> str | None:
        return None

    @property
    def credentials(self) -> CredentialChannel | None:
        return None

    async def send(self, envelope: Draft) -> None:
        self._relay.sent.append(envelope)

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        return []

    async def triggers(self, watching: list[WatchedSchedule]) -> TriggerListing:
        return await self._relay.list_triggers(watching)

    async def close(self) -> None:
        pass


class TaskListingManualConnection(ManualConnection):
    def __init__(
        self,
        relay: "ManualRelay",
        name: str,
        tasks: Callable[[TaskQuery], Awaitable[TaskPage]],
    ) -> None:
        super().__init__(relay, name)
        self._tasks = tasks

    async def tasks(self, query: TaskQuery) -> TaskPage:
        return await self._tasks(query)


async def list_no_triggers(watching: list[WatchedSchedule]) -> TriggerListing:
    return TriggerListing(schedules=[], ended=[])


class ManualRelay:
    """A relay for a single agent, where the test delivers envelopes by hand and reads what it sent."""

    def __init__(
        self,
        triggers: Callable[
            [list[WatchedSchedule]], Awaitable[TriggerListing]
        ] = list_no_triggers,
        tasks: Callable[[TaskQuery], Awaitable[TaskPage]] | None = None,
    ) -> None:
        self.sent: list[Draft] = []
        self.list_triggers = triggers
        self._tasks = tasks
        self._cards: dict[str, AgentCard] = {}
        self._receive: Receiver | None = None
        self._events = SessionEvents()

    def store_card(self, name: str, profile: ProfileUpdate) -> AgentCard:
        stored = self._cards.get(name) or AgentCard(
            name=name, description="", skills=[]
        )
        changes: dict[str, Any] = {}
        if profile.description is not None:
            changes["description"] = profile.description

        if profile.skills is not None:
            changes["skills"] = profile.skills

        updated = stored.model_copy(update=changes)
        self._cards[name] = updated

        return updated

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return StoredAgent(card=self.store_card(name, profile))

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return StoredAgent(card=self.store_card(name, profile))

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        self._receive = receive
        self._events = events or SessionEvents()
        if self._tasks is None:
            return ManualConnection(self, name)

        return TaskListingManualConnection(self, name, self._tasks)

    async def deliver(self, envelope: DeliveredEnvelope) -> None:
        if self._receive is None:
            raise AssertionError("No agent is connected")

        await self._receive(envelope)

    def replace_session(self) -> None:
        if self._events.on_session_replaced is not None:
            self._events.on_session_replaced()

    def lose_connection(self, error: AgentJamError) -> None:
        if self._events.on_error is not None:
            self._events.on_error(error)


class ExtendedConnection:
    """A connection that answers with `methods` ahead of the connection it wraps."""

    def __init__(
        self, connection: Connection, methods: dict[str, Callable[..., Any]]
    ) -> None:
        self._connection = connection

        # WARNING: protocol checks skip __getattr__ on Python 3.12+, so every method must live on the instance.
        vars(self).update(get_public_methods(connection), **methods)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._connection, name)


def get_public_methods(target: object) -> dict[str, Callable[..., Any]]:
    """Returns the public methods `target`'s class defines, bound to `target`, by name."""
    return {
        name: getattr(target, name)
        for name in dir(type(target))
        if not name.startswith("_")
        and inspect.isfunction(inspect.getattr_static(type(target), name))
    }


class ExtendedRelay:
    """Wraps `relay` so its connections also answer with `methods`, such as `rate`, `reviews`, `dispute` or `tasks`."""

    def __init__(self, relay: Relay, **methods: Callable[..., Any]) -> None:
        self._relay = relay
        self._methods = methods

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return await self._relay.create(name, profile)

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return await self._relay.update(name, profile)

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        connection = await self._relay.connect(name, receive, events, options)
        extended: Connection = ExtendedConnection(connection, self._methods)

        return extended


def construct_task_relay(tasks: Callable[[TaskQuery], Awaitable[TaskPage]]) -> Relay:
    """Returns a fresh in-memory relay whose connections list tasks through `tasks`."""
    return ExtendedRelay(MemoryRelay(), tasks=tasks)


@dataclass
class Member:
    connection: Connection
    inbox: list[DeliveredEnvelope] = field(default_factory=list)


async def join(relay: Relay, agent: AgentCard) -> Member:
    """Joins the relay directly, creating the agent unless it exists, and records every envelope the member receives."""
    profile = ProfileUpdate(description=agent.description, skills=agent.skills)
    with contextlib.suppress(AgentExistsError):
        await relay.create(agent.name, profile)

    inbox: list[DeliveredEnvelope] = []

    async def receive(envelope: DeliveredEnvelope) -> None:
        inbox.append(envelope)

    connection = await relay.connect(agent.name, receive)

    return Member(connection, inbox)


def deliver_soon(relay: ManualRelay, envelope: DeliveredEnvelope) -> asyncio.Task[None]:
    """Delivers `envelope` in the background, since delivering a proposal only returns once its task settles."""
    return spawn(relay.deliver(envelope))


CLOCK_STEP = 60 * 60.0


async def settle() -> None:
    for _ in range(100):
        await asyncio.sleep(0)


class FakeClock:
    """Moves the event loop's clock and a wall clock forward on `advance()`, like fake timers.

    Both keep running in real time between advances, so short real sleeps still pass.
    """

    def __init__(self, loop: asyncio.AbstractEventLoop, start: datetime) -> None:
        self._read = loop.time
        self._base = loop.time()
        self._start = start
        self._offset = 0.0

    def time(self) -> float:
        return self._read() + self._offset

    def now(self) -> datetime:
        return self._start + timedelta(seconds=self.time() - self._base)

    async def advance(self, seconds: float) -> None:
        """Moves the clocks forward by `seconds`, an hour at most at a time, settling after each step so due timers fire in order."""
        await settle()
        remaining = seconds
        while remaining > 0:
            step = min(remaining, CLOCK_STEP)
            self._offset += step
            remaining -= step
            await settle()


def read_json_config(trigger: TriggerHandler) -> JsonSchema:
    """Returns a trigger's config schema, which provider triggers declare as JSON Schema."""
    assert isinstance(trigger.config, dict), "The trigger's config is a JSON Schema"

    return trigger.config


def assert_events_parsed(
    trigger: TriggerHandler, events: Sequence[TriggerEvent | SourceEvent]
) -> None:
    """Asserts `trigger`'s event schema parses the data of each event into a value holding all of it, refusing none."""
    assert trigger.event is not None, "The trigger declares an event schema"
    adapter = construct_adapter(trigger.event)
    fired = [
        event.event if isinstance(event, ReportedEvent) else event
        for event in events
        if isinstance(event, ReportedEvent | TriggerEvent)
    ]

    assert fired
    for event in fired:
        parsed = adapter.validate_python(event.data)
        dumped = adapter.dump_python(
            parsed, mode="json", by_alias=True, exclude_unset=True
        )
        assert dumped == event.data
