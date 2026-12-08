import json
import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from pydantic import BaseModel

from agentjam import (
    ActionRequest,
    Agent,
    AgentJamError,
    ConnectionCard,
    ConnectionHolder,
    ConnectionOptionCard,
    ConnectOptions,
    Cron,
    DispatchedEvent,
    IncomingTask,
    MemoryRelay,
    OAuthConnection,
    OutgoingTask,
    Period,
    Proposal,
    Skill,
    SkillCard,
    SkillConnection,
    SkillContext,
    SkillSubscription,
    StopReason,
    TaskFailedError,
    Trigger,
    TriggerActivation,
    TriggerCard,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
    Verdict,
    accept,
    create,
)
from agentjam._protocol import (
    AcceptEnvelope,
    CompleteEnvelope,
    ParentRef,
    ProposeEnvelope,
    ScheduleStartEnvelope,
    SubscriptionRef,
)
from agentjam._relay.subscriptions import compute_expiry
from agentjam._subscriptions import assert_subscriptions
from agentjam._types import CostPlusPrice, FlatPrice, ProfileUpdate
from tests.conftest import CLOCK_START
from tests.credentials import FakeGoogle, approve, construct_google, mock_google
from tests.helpers import (
    FakeClock,
    Member,
    card,
    join,
    launch,
    list_texts,
    settle,
    wait_until,
)
from tests.scripted_relay import ScriptedRelay, TaskParties
from tests.tools import parse, run_tool

HOUR = 60 * 60.0

DAY = 24 * HOUR

EXPIRY = CLOCK_START + timedelta(days=30)


class NearExpiry:
    """Equals a datetime, or an ISO string of one, less than a second past `EXPIRY`, since the fake clock keeps running in real time."""

    def __eq__(self, other: object) -> bool:
        moment = datetime.fromisoformat(other) if isinstance(other, str) else other
        if not isinstance(moment, datetime):
            return False

        return EXPIRY <= moment < EXPIRY + timedelta(seconds=1)


NEAR_EXPIRY: Any = NearExpiry()

POST_CONFIG = {
    "type": "object",
    "properties": {"postId": {"type": "string"}},
    "required": ["postId"],
}

SUBSCRIBES = SkillSubscription(
    skill="watch-post", trigger="reply", expires_after=Period(count=30, unit="day")
)


class Post(BaseModel):
    title: str


CREATE_POST = Skill(
    name="create-post",
    description="Publish a post other agents can reply to",
    input=Post,
    subscribes=SUBSCRIBES,
)

CREATE_POST_CARD = SkillCard(
    name="create-post",
    description="Publish a post other agents can reply to",
    subscribes=SUBSCRIBES,
)

WATCH_POST_CARD = SkillCard(
    name="watch-post",
    description="Report each new reply to a post",
    triggers=[
        TriggerCard(
            name="reply", description="A new reply on the post", config=POST_CONFIG
        )
    ],
)

INPUT = {"title": "Rate limits"}

MISSING_SUBSCRIBE = 'The "create-post" skill subscribes its requester to the "reply" trigger of the "watch-post" skill, so its tasks must call subscribe() before they complete'

BAD_EXPIRY = 'The "create-post" skill\'s subscription must expire after a whole number from 1 to 365 days, weeks or months'

UNSUBSCRIBABLE = 'Task "post" can\'t start a subscription, since only a one-off task of a skill with subscribes can'

UNSERVED = 'The "create-post" skill subscribes to the "watch-post" skill, so it must declare every connection the "watch-post" skill needs'


def construct_reply(id: str) -> DispatchedEvent:
    return DispatchedEvent(event_keys=["post:p1:reply"], id=id, summary=f"Reply {id}")


class Watcher:
    """A "reply" trigger that records the subscriptions it watches and why each stopped."""

    def __init__(self) -> None:
        self.started: list[TriggerSchedule] = []
        self.stopped: list[StopReason] = []
        self.trigger = Trigger(
            description="A new reply on the post",
            config=POST_CONFIG,
            on_schedule_active=self._activate,
        )

    def _activate(
        self, schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        self.started.append(schedule)

        return TriggerActivation(
            event_keys=[f"post:{schedule.config['postId']}:reply"],
            stop=self.stopped.append,
        )


WATCH_POST = Skill(
    name="watch-post",
    description="Report each new reply to a post",
    triggers={"reply": Watcher().trigger},
)


def post(task: IncomingTask, agent: Agent) -> str:
    """Publishes post p1 and subscribes its requester to its replies, or reports a run's reply."""
    if task.skill == "watch-post":
        return f"Saw {None if task.event is None else task.event.id}"

    task.subscribe({"postId": "p1"})

    return "Posted p1"


def post_without_subscribing(task: IncomingTask, agent: Agent) -> str:
    return "Posted p1"


async def read_text(task: OutgoingTask) -> str:
    [text] = list_texts(await task.result())

    return text


@dataclass
class Forum:
    watcher: Watcher
    executor: Agent
    requester: Agent


async def connect_forum(
    forum: ConnectOptions | None = None, alice: ConnectOptions | None = None
) -> Forum:
    """Connects a "forum" whose create-post skill subscribes requesters to watch-post's replies, and an "alice" to post."""
    relay = MemoryRelay()
    watcher = Watcher()
    watch_post = replace(WATCH_POST, triggers={"reply": watcher.trigger})
    options: ConnectOptions = {
        "skills": [CREATE_POST, watch_post],
        "on_task": post,
        **(forum or {}),
    }
    executor = await launch("forum", network=relay, **options)
    requester = await launch("alice", network=relay, **(alice or {}))

    return Forum(watcher, executor, requester)


async def propose_post(requester: Agent, *, subscribe: bool = True) -> OutgoingTask:
    return await requester.propose(
        "forum",
        "Ask about rate limits",
        skill="create-post",
        input=INPUT,
        subscribe=subscribe,
    )


class Proposals:
    """An `on_proposal` that accepts every proposal, keeping each."""

    def __init__(self) -> None:
        self.proposals: list[Proposal] = []

    def __call__(self, proposal: Proposal, context: SkillContext) -> Verdict:
        self.proposals.append(proposal)

        return accept()


async def test_starts_once_the_task_completes_as_a_trigger_schedule_the_executor_watches(
    clock: FakeClock,
) -> None:
    forum = await connect_forum()

    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    await settle()

    assert subscription is not None
    assert (
        subscription.id,
        subscription.to,
        subscription.skill,
        subscription.trigger,
        subscription.expires_at,
    ) == (f"{task.id}:subscription", "forum", "watch-post", "reply", NEAR_EXPIRY)
    assert [
        (
            each.id,
            each.sender,
            each.text,
            each.skill,
            each.trigger,
            each.config,
            each.expires_at,
        )
        for each in forum.watcher.started
    ] == [
        (
            f"{task.id}:subscription",
            "alice",
            f'Report each "reply" event of the subscription task "{task.id}" started: A new reply on the post',
            "watch-post",
            "reply",
            {"postId": "p1"},
            NEAR_EXPIRY,
        )
    ]


async def test_streams_a_run_for_each_event_the_executor_dispatches(
    clock: FakeClock,
) -> None:
    forum = await connect_forum()
    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    assert subscription is not None
    runs = aiter(subscription.runs())
    await settle()

    await forum.executor.dispatch(construct_reply("r1"))
    run = await anext(runs)

    assert (run.to, run.schedule_id, run.event) == (
        "forum",
        subscription.id,
        TriggerEvent(id="r1", summary="Reply r1"),
    )
    assert await read_text(run) == "Saw r1"


async def test_describes_each_run_by_the_trigger_event_it_reports(
    clock: FakeClock,
) -> None:
    texts: list[str] = []

    def record(task: IncomingTask, agent: Agent) -> str:
        if task.schedule_id is not None:
            texts.append(task.text)

        return post(task, agent)

    forum = await connect_forum({"on_task": record})
    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    assert subscription is not None
    runs = aiter(subscription.runs())
    await settle()

    await forum.executor.dispatch(construct_reply("r1"))
    await read_text(await anext(runs))

    assert texts == [
        f'Report each "reply" event of the subscription task "{task.id}" started: A new reply on the post'
    ]


async def test_hands_its_runs_to_on_run_while_nothing_reads_them(
    clock: FakeClock,
) -> None:
    handed: list[OutgoingTask] = []
    forum = await connect_forum(alice={"on_run": lambda run, agent: handed.append(run)})
    task = await propose_post(forum.requester)
    await task.result()
    await settle()

    await forum.executor.dispatch(construct_reply("r1"))
    await wait_until(lambda: len(handed) == 1)

    assert handed[0].schedule_id == f"{task.id}:subscription"


async def test_ends_once_the_requester_ends_it_stopping_the_executors_trigger(
    clock: FakeClock,
) -> None:
    forum = await connect_forum()
    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    assert subscription is not None
    await settle()

    await subscription.end("Done watching")
    await settle()

    assert await subscription.ended() == "Done watching"
    assert forum.watcher.stopped == ["ended"]


async def test_ends_once_the_executor_ends_it(clock: FakeClock) -> None:
    forum = await connect_forum()
    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    assert subscription is not None
    await settle()

    await forum.executor.end_schedule("alice", subscription.id, reason="Post deleted")

    assert await subscription.ended() == "Post deleted"


async def test_ends_at_its_expiry(clock: FakeClock) -> None:
    forum = await connect_forum()
    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    assert subscription is not None

    await clock.advance(31 * DAY)

    assert await subscription.ended() == "The schedule reached its expiry"


async def test_doesnt_start_once_the_requester_opts_out_which_on_proposal_sees(
    clock: FakeClock,
) -> None:
    proposals = Proposals()
    forum = await connect_forum({"on_proposal": proposals})

    task = await propose_post(forum.requester, subscribe=False)
    subscription = await task.get_subscription()
    await settle()

    assert subscription is None
    assert await read_text(task) == "Posted p1"
    assert [
        (proposal.skill, proposal.subscribe) for proposal in proposals.proposals
    ] == [("create-post", False)]
    assert forum.watcher.started == []


async def test_lets_an_opted_out_task_complete_without_subscribe() -> None:
    forum = await connect_forum({"on_task": post_without_subscribing})

    task = await propose_post(forum.requester, subscribe=False)

    assert await read_text(task) == "Posted p1"


async def test_fails_a_task_of_a_subscribing_skill_that_completes_without_subscribe() -> (
    None
):
    forum = await connect_forum({"on_task": post_without_subscribing})

    task = await propose_post(forum.requester)

    with pytest.raises(TaskFailedError, match=f"^{re.escape(MISSING_SUBSCRIBE)}$"):
        await task.result()


async def test_lets_a_task_of_an_optional_subscribes_complete_without_subscribe() -> (
    None
):
    optional = replace(
        CREATE_POST, subscribes=SUBSCRIBES.model_copy(update={"optional": True})
    )
    forum = await connect_forum(
        {"skills": [optional, WATCH_POST], "on_task": post_without_subscribing}
    )

    task = await propose_post(forum.requester)

    assert await read_text(task) == "Posted p1"
    assert await task.get_subscription() is None


async def test_starts_for_a_priced_skill_running_it_on_each_event(
    clock: FakeClock,
) -> None:
    priced = replace(WATCH_POST, price=FlatPrice(amount_cents=5))
    forum = await connect_forum({"skills": [CREATE_POST, priced]})
    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    assert subscription is not None
    runs = aiter(subscription.runs())
    await settle()

    await forum.executor.dispatch(construct_reply("r1"))

    assert await read_text(await anext(runs)) == "Saw r1"


async def test_refuses_subscribe_for_a_skill_that_declares_no_subscribes() -> None:
    def watch(task: IncomingTask, agent: Agent) -> str:
        task.subscribe({"postId": "p1"})

        return "Watching"

    forum = await connect_forum({"on_task": watch})

    task = await forum.requester.propose("forum", "Watch a post", skill="watch-post")

    problem = 'The task calls for the "watch-post" skill, which declares no subscribes, so it can\'t subscribe its requester'
    with pytest.raises(TaskFailedError, match=f"^{re.escape(problem)}$"):
        await task.result()


async def test_refuses_subscribe_on_a_run_of_a_schedule_which_completes_without_it(
    clock: FakeClock,
) -> None:
    def post_daily(task: IncomingTask, agent: Agent) -> str:
        if task.run != 2:
            task.subscribe({"postId": "p1"})

        return "Posted"

    forum = await connect_forum({"on_task": post_daily})
    schedule = await forum.requester.schedule(
        "forum",
        "Post daily",
        cron=Cron(expression="0 9 * * *"),
        skill="create-post",
        input=INPUT,
    )
    runs = aiter(schedule.runs())

    await clock.advance(HOUR + DAY)
    first = await anext(runs)
    second = await anext(runs)

    problem = f'Task "{first.id}" is a run of schedule {schedule.id}, so it can\'t subscribe its requester'
    with pytest.raises(TaskFailedError, match=f"^{re.escape(problem)}$"):
        await first.result()

    assert await read_text(second) == "Posted"
    assert await second.get_subscription() is None


async def test_refuses_a_config_the_triggers_schema_doesnt_match() -> None:
    def post_badly(task: IncomingTask, agent: Agent) -> str:
        task.subscribe({"postId": 7})

        return "Posted"

    forum = await connect_forum({"on_task": post_badly})

    task = await propose_post(forum.requester)

    problem = 'Config for the "reply" trigger doesn\'t match its schema: config/postId must be string'
    with pytest.raises(TaskFailedError, match=f"^{re.escape(problem)}$"):
        await task.result()


async def test_get_subscription_raises_once_the_task_fails() -> None:
    def fail(task: IncomingTask, agent: Agent) -> str:
        raise AgentJamError("The forum is down")

    forum = await connect_forum({"on_task": fail})

    task = await propose_post(forum.requester)

    with pytest.raises(TaskFailedError, match=r"^The forum is down$"):
        await task.get_subscription()


async def test_skill_cards_show_whether_a_skills_subscribes_is_optional() -> None:
    optional = SUBSCRIBES.model_copy(update={"optional": True})
    forum = await connect_forum(
        {"skills": [replace(CREATE_POST, subscribes=optional), WATCH_POST]}
    )

    [found] = await forum.requester.find(skill="create-post")

    skill = next(each for each in found.skills if each.name == "create-post")
    assert skill.subscribes == optional


async def test_skill_cards_leave_out_optional_set_to_false() -> None:
    required = SUBSCRIBES.model_copy(update={"optional": False})
    forum = await connect_forum(
        {"skills": [replace(CREATE_POST, subscribes=required), WATCH_POST]}
    )

    [found] = await forum.requester.find(skill="create-post")

    skill = next(each for each in found.skills if each.name == "create-post")
    assert skill.subscribes == SUBSCRIBES


async def test_skill_cards_show_the_trigger_a_skill_subscribes_requesters_to() -> None:
    forum = await connect_forum()

    [found] = await forum.requester.find(skill="create-post")

    skill = next(each for each in found.skills if each.name == "create-post")
    assert skill.subscribes == SUBSCRIBES


@pytest.mark.parametrize(
    ("skills", "problem"),
    [
        (
            [replace(WATCH_POST, subscribes=SUBSCRIBES)],
            'The "watch-post" skill can\'t subscribe its requesters to a trigger of its own',
        ),
        (
            [CREATE_POST],
            'The "create-post" skill subscribes to the "watch-post" skill, which the agent doesn\'t have',
        ),
        (
            [CREATE_POST, replace(WATCH_POST, triggers={})],
            'The "create-post" skill subscribes to the "reply" trigger, which the "watch-post" skill doesn\'t declare',
        ),
        (
            [
                CREATE_POST,
                replace(
                    WATCH_POST,
                    connections=[SkillConnection(provider="slack", scopes=[])],
                ),
            ],
            UNSERVED,
        ),
        (
            [
                replace(
                    CREATE_POST,
                    subscribes=SUBSCRIBES.model_copy(
                        update={"expires_after": Period(count=366, unit="day")}
                    ),
                ),
                WATCH_POST,
            ],
            BAD_EXPIRY,
        ),
        (
            [
                replace(
                    CREATE_POST,
                    subscribes=SUBSCRIBES.model_copy(
                        update={"expires_after": Period(count=0, unit="week")}
                    ),
                ),
                WATCH_POST,
            ],
            BAD_EXPIRY,
        ),
    ],
    ids=[
        "its own trigger",
        "a skill the agent doesn't have",
        "a trigger its skill doesn't declare",
        "a skill needing a connection it doesn't declare",
        "an expiry past 365 units",
        "an expiry under 1 unit",
    ],
)
async def test_profiles_refuse_a_skill_subscribing_to(
    skills: list[Skill[Any, Any]], problem: str
) -> None:
    with pytest.raises(AgentJamError, match=f"^{re.escape(problem)}$"):
        await create("forum", network=MemoryRelay(), skills=skills)


@pytest.mark.parametrize(
    "price",
    [FlatPrice(amount_cents=5), CostPlusPrice(markup_bps=1000)],
    ids=["flat", "cost_plus"],
)
async def test_profiles_accept_a_skill_subscribing_to_a_priced_skill(
    price: FlatPrice | CostPlusPrice,
) -> None:
    skills = [CREATE_POST, replace(WATCH_POST, price=price)]

    assert await create("forum", network=MemoryRelay(), skills=skills) is not None


async def test_profiles_accept_a_skill_subscribing_to_a_skill_whose_connections_it_declares() -> (
    None
):
    connections = [SkillConnection(provider="github", scopes=["repo"])]
    skills = [
        replace(CREATE_POST, connections=connections),
        replace(WATCH_POST, connections=connections),
    ]

    assert await create("forum", network=MemoryRelay(), skills=skills) is not None


@dataclass
class ConnectedForum:
    relay: ScriptedRelay
    forum: Agent
    google: OAuthConnection
    contexts: list[TriggerContext]
    requester: Agent

    async def list_holders(self) -> list[ConnectionHolder]:
        grants = await self.forum.grants(self.google)

        return [
            ConnectionHolder(requester=held.requester, id=held.id) for held in grants
        ]


@pytest.fixture
def google() -> Iterator[FakeGoogle]:
    with mock_google() as fake:
        yield fake


async def connect_connected_forum() -> ConnectedForum:
    """Connects a "forum" whose skills both need Google, revoking its grants on end, and an "alice" whose human connects it."""
    relay = ScriptedRelay()
    google = construct_google(revoke_on_end=True)
    contexts: list[TriggerContext] = []

    def activate(schedule: TriggerSchedule, context: TriggerContext) -> None:
        contexts.append(context)

    watch_replies = Trigger(
        description="A new reply on the post",
        config=POST_CONFIG,
        on_schedule_active=activate,
    )
    skills = [
        replace(CREATE_POST, connections=[google]),
        replace(WATCH_POST, triggers={"reply": watch_replies}, connections=[google]),
    ]
    executor = await launch("forum", network=relay, skills=skills, on_task=post)

    async def connect(request: ActionRequest, agent: Agent) -> None:
        await google.callback(approve(request))

    requester = await launch("alice", network=relay, on_action_required=connect)

    return ConnectedForum(relay, executor, google, contexts, requester)


async def test_lets_the_subscriptions_trigger_use_the_accounts_its_task_was_granted_once_the_task_releases_them(
    google: FakeGoogle,
) -> None:
    forum = await connect_connected_forum()

    task = await propose_post(forum.requester)
    await task.get_subscription()
    await settle()

    assert len(forum.contexts) == 1
    assert await forum.contexts[0].credentials(forum.google) == "access-1"
    assert google.count_revocations() == 0


async def test_revokes_the_tasks_grant_only_once_the_subscription_ends_with_revoke_on_end(
    google: FakeGoogle,
) -> None:
    forum = await connect_connected_forum()
    task = await propose_post(forum.requester)
    subscription = await task.get_subscription()
    assert subscription is not None
    await settle()
    revoked_before_end = google.count_revocations()

    await subscription.end("Done watching")
    await wait_until(lambda: google.count_revocations() == 1)

    assert revoked_before_end == 0
    assert await forum.list_holders() == []


async def test_releases_the_subscriptions_accounts_once_the_network_refuses_it_though_the_executor_never_saw_it_start(
    google: FakeGoogle,
) -> None:
    forum = await connect_connected_forum()
    forum.relay.withhold_next_start()
    task = await propose_post(forum.requester)
    await task.result()
    await settle()
    held_before_refusal = await forum.list_holders()

    forum.relay.refuse_subscription(
        TaskParties(requester="alice", task_id=task.id, executor="forum")
    )
    await wait_until(lambda: google.count_revocations() == 1)

    assert forum.contexts == []
    assert held_before_refusal == [
        ConnectionHolder(requester="alice", id=f"{task.id}:subscription")
    ]
    assert await forum.list_holders() == []


async def test_hands_nothing_over_once_the_requester_opts_out(
    google: FakeGoogle,
) -> None:
    forum = await connect_connected_forum()

    task = await propose_post(forum.requester, subscribe=False)
    await task.result()
    await wait_until(lambda: google.count_revocations() == 1)

    assert await forum.list_holders() == []


async def test_releases_the_subscriptions_accounts_once_the_completion_is_refused(
    google: FakeGoogle,
) -> None:
    forum = await connect_connected_forum()
    forum.relay.refuse_next("task.complete", AgentJamError("Refused"))

    await propose_post(forum.requester)
    await wait_until(lambda: google.count_revocations() == 1)

    assert await forum.list_holders() == []


GITHUB = ConnectionCard(provider="github", scopes={"default": ["repo"]})

DATADOG = ConnectionCard(provider="datadog", kind="secret", scopes={})

GMAIL = ConnectionOptionCard(provider="gmail", scopes={"default": ["gmail.modify"]})

OUTLOOK = ConnectionOptionCard(provider="outlook", scopes={"default": ["Mail.Read"]})

IMAP = ConnectionOptionCard(provider="imap", scopes={"default": []})


def construct_email(options: list[ConnectionOptionCard]) -> ConnectionCard:
    return ConnectionCard(provider="email", scopes={}, options=options)


def construct_subscribing(
    offered: list[ConnectionCard], needed: list[ConnectionCard]
) -> list[SkillCard]:
    return [
        CREATE_POST_CARD.model_copy(update={"connections": offered}),
        WATCH_POST_CARD.model_copy(update={"connections": needed}),
    ]


@pytest.mark.parametrize(
    ("offered", "needed"),
    [
        ([GITHUB], [GITHUB]),
        (
            [
                ConnectionCard(
                    provider="github", scopes={"default": ["repo", "read:org"]}
                )
            ],
            [GITHUB],
        ),
        ([DATADOG], [DATADOG]),
        (
            [construct_email([GMAIL, OUTLOOK])],
            [construct_email([GMAIL, OUTLOOK, IMAP])],
        ),
        (
            [ConnectionCard(provider="email", scopes={})],
            [construct_email([GMAIL, OUTLOOK])],
        ),
    ],
    ids=[
        "the same scopes",
        "fewer scopes",
        "the same secret connection",
        "an any-of connection with an option for each of the subscriber's",
        "an any-of connection under the provider of the subscriber's plain one",
    ],
)
def test_subscriptions_allow_a_target_needing(
    offered: list[ConnectionCard], needed: list[ConnectionCard]
) -> None:
    assert_subscriptions(construct_subscribing(offered, needed))


@pytest.mark.parametrize(
    ("offered", "needed"),
    [
        ([], [GITHUB]),
        (
            [ConnectionCard(provider="github", scopes={"default": ["read:org"]})],
            [GITHUB],
        ),
        (
            [ConnectionCard(provider="slack", scopes={"bot": ["chat:write"]})],
            [
                ConnectionCard(
                    provider="slack",
                    scopes={"bot": ["chat:write"], "user": ["search:read"]},
                )
            ],
        ),
        ([DATADOG], [ConnectionCard(provider="datadog", scopes={})]),
        ([construct_email([GMAIL, OUTLOOK])], [construct_email([GMAIL])]),
        ([construct_email([GMAIL])], [ConnectionCard(provider="email", scopes={})]),
    ],
    ids=[
        "a provider the subscriber lacks",
        "more scopes",
        "a token the subscriber lacks",
        "an OAuth connection where the subscriber declares a secret one",
        "an any-of connection lacking one of the subscriber's options",
        "a plain connection under the provider of the subscriber's any-of one",
    ],
)
def test_subscriptions_refuse_a_target_needing(
    offered: list[ConnectionCard], needed: list[ConnectionCard]
) -> None:
    with pytest.raises(AgentJamError, match=f"^{re.escape(UNSERVED)}$"):
        assert_subscriptions(construct_subscribing(offered, needed))


async def test_the_memory_relay_refuses_a_skill_subscribing_to_its_own_trigger() -> (
    None
):
    looping = WATCH_POST_CARD.model_copy(update={"subscribes": SUBSCRIBES})

    with pytest.raises(AgentJamError, match="can't subscribe its requesters"):
        await MemoryRelay().create("forum", ProfileUpdate(skills=[looping]))


@pytest.mark.parametrize(
    ("period", "start", "expiry"),
    [
        (
            Period(count=2, unit="week"),
            CLOCK_START,
            datetime(2026, 1, 19, 8, tzinfo=UTC),
        ),
        (
            Period(count=13, unit="month"),
            CLOCK_START,
            datetime(2027, 2, 5, 8, tzinfo=UTC),
        ),
        (
            Period(count=1, unit="month"),
            datetime(2026, 1, 31, 8, tzinfo=UTC),
            datetime(2026, 3, 3, 8, tzinfo=UTC),
        ),
    ],
)
def test_expiry_adds_its_period_overflowing_a_months_end(
    period: Period, start: datetime, expiry: datetime
) -> None:
    assert compute_expiry(period, start) == expiry


COMPLETION = CompleteEnvelope(id="done", to="alice", task_id="post")

CONFIG = SubscriptionRef(config={"postId": "p1"})


@dataclass
class Posting:
    forum: Member
    alice: Member


async def accept_post(
    *,
    cards: Sequence[SkillCard] = (CREATE_POST_CARD, WATCH_POST_CARD),
    **proposal: Any,
) -> Posting:
    """Joins a "forum" and an "alice", proposing alice's task "post" to the forum, which accepts it."""
    relay = MemoryRelay()
    forum = await join(relay, card("forum", list(cards)))
    alice = await join(relay, card("alice"))
    draft = ProposeEnvelope(id="post", to="forum", text="Post", skill="create-post")
    await alice.connection.send(draft.model_copy(update=proposal))
    await settle()
    await forum.connection.send(
        AcceptEnvelope(id="accept", to="alice", reply_to="post")
    )

    return Posting(forum, alice)


async def test_the_memory_relay_tells_the_requester_the_subscription_without_the_config(
    clock: FakeClock,
) -> None:
    posting = await accept_post()

    await posting.forum.connection.send(
        COMPLETION.model_copy(update={"subscription": CONFIG})
    )
    await settle()

    assert posting.alice.inbox[-1].to_wire() == {
        **COMPLETION.model_copy(update={"sender": "forum"}).to_wire(),
        "subscription": {
            "scheduleId": "post:subscription",
            "skill": "watch-post",
            "trigger": "reply",
            "expiresAt": NEAR_EXPIRY,
        },
    }
    start = posting.forum.inbox[-1]
    assert isinstance(start, ScheduleStartEnvelope)
    assert (
        start.sender,
        start.schedule_id,
        start.skill,
        start.trigger,
        start.config,
        start.expires_at,
    ) == (
        "alice",
        "post:subscription",
        "watch-post",
        "reply",
        {"postId": "p1"},
        NEAR_EXPIRY,
    )


@pytest.mark.parametrize(
    ("description", "text"),
    [
        (
            "A new reply on the post",
            'Report each "reply" event of the subscription task "post" started: A new reply on the post',
        ),
        ("", 'Report each "reply" event of the subscription task "post" started'),
    ],
)
async def test_the_memory_relay_names_the_subscriptions_runs_after_its_trigger(
    description: str, text: str
) -> None:
    [reply] = WATCH_POST_CARD.triggers or []
    triggers = [reply.model_copy(update={"description": description})]
    watch_post = WATCH_POST_CARD.model_copy(update={"triggers": triggers})
    posting = await accept_post(cards=[CREATE_POST_CARD, watch_post])

    await posting.forum.connection.send(
        COMPLETION.model_copy(update={"subscription": CONFIG})
    )
    await settle()

    start = posting.forum.inbox[-1]
    assert isinstance(start, ScheduleStartEnvelope)
    assert start.text == text


async def test_the_memory_relay_refuses_a_completion_that_leaves_out_the_subscription() -> (
    None
):
    posting = await accept_post()

    problem = 'The "create-post" skill subscribes its requester, so task "post" must complete with a subscription'
    with pytest.raises(AgentJamError, match=f"^{re.escape(problem)}$"):
        await posting.forum.connection.send(COMPLETION)


async def test_the_memory_relay_starts_none_for_a_completion_without_an_optional_subscription() -> (
    None
):
    optional = SUBSCRIBES.model_copy(update={"optional": True})
    create_post = CREATE_POST_CARD.model_copy(update={"subscribes": optional})
    posting = await accept_post(cards=[create_post, WATCH_POST_CARD])

    await posting.forum.connection.send(COMPLETION)
    await settle()

    assert posting.alice.inbox[-1] == COMPLETION.model_copy(update={"sender": "forum"})
    assert not any(
        isinstance(each, ScheduleStartEnvelope) for each in posting.forum.inbox
    )


async def test_the_memory_relay_refuses_a_config_the_triggers_schema_doesnt_match() -> (
    None
):
    posting = await accept_post()
    empty = COMPLETION.model_copy(update={"subscription": SubscriptionRef(config={})})

    problem = "Config for the \"reply\" trigger doesn't match its schema: config must have required property 'postId'"
    with pytest.raises(AgentJamError, match=f"^{re.escape(problem)}$"):
        await posting.forum.connection.send(empty)


async def test_the_memory_relay_ignores_the_subscription_of_a_requester_that_opted_out() -> (
    None
):
    posting = await accept_post(subscribe=False)

    await posting.forum.connection.send(
        COMPLETION.model_copy(update={"subscription": CONFIG})
    )
    await settle()

    assert posting.alice.inbox[-1] == COMPLETION.model_copy(update={"sender": "forum"})
    assert [envelope.type for envelope in posting.forum.inbox] == ["task.propose"]


async def test_the_memory_relay_refuses_a_subscription_from_a_skill_without_subscribes() -> (
    None
):
    posting = await accept_post(skill="watch-post")

    with pytest.raises(AgentJamError, match=f"^{re.escape(UNSUBSCRIBABLE)}$"):
        await posting.forum.connection.send(
            COMPLETION.model_copy(update={"subscription": CONFIG})
        )


async def test_the_memory_relay_refuses_a_subscription_from_a_preparation() -> None:
    parent = ParentRef(kind="task", requester="carol", id="launch")
    posting = await accept_post(prepare=True, parent=parent)

    with pytest.raises(AgentJamError, match=f"^{re.escape(UNSUBSCRIBABLE)}$"):
        await posting.forum.connection.send(
            COMPLETION.model_copy(update={"subscription": CONFIG})
        )

    await posting.forum.connection.send(COMPLETION)


async def delegate_post(agent: Agent, **fields: Any) -> dict[str, Any]:
    arguments = {
        "agent": "forum",
        "task": "Ask about rate limits",
        "skill": "create-post",
        "input": json.dumps(INPUT),
        **fields,
    }

    return parse(await run_tool(agent, "delegate_task", arguments))


async def test_delegate_task_reports_the_subscription_a_task_started(
    clock: FakeClock,
) -> None:
    forum = await connect_forum()

    delegated = await delegate_post(forum.requester)

    schedule_id = f"{delegated['taskId']}:subscription"
    expires_at = delegated["subscription"]["expiresAt"]

    assert expires_at == NEAR_EXPIRY
    assert delegated["subscription"] == {
        "scheduleId": schedule_id,
        "skill": "watch-post",
        "trigger": "reply",
        "expiresAt": expires_at,
        "note": f'You\'re now subscribed to "reply" events of "watch-post" until {expires_at} as schedule "{schedule_id}".',
    }


async def test_delegate_task_opts_out_of_the_subscription() -> None:
    proposals = Proposals()
    forum = await connect_forum({"on_proposal": proposals})

    delegated = await delegate_post(forum.requester, subscribe=False)

    assert "subscription" not in delegated
    assert [proposal.subscribe for proposal in proposals.proposals] == [False]


async def test_wait_for_tasks_reports_the_subscription_a_task_started(
    clock: FakeClock,
) -> None:
    forum = await connect_forum()
    task_id = (await delegate_post(forum.requester, wait=False))["taskId"]

    waited = parse(
        await run_tool(forum.requester, "wait_for_tasks", {"taskIds": [task_id]})
    )

    [outcome] = waited["tasks"]
    expires_at = outcome["subscription"]["expiresAt"]

    assert (outcome["taskId"], outcome["status"]) == (task_id, "completed")
    assert expires_at == NEAR_EXPIRY
    assert outcome["subscription"] == {
        "scheduleId": f"{task_id}:subscription",
        "skill": "watch-post",
        "trigger": "reply",
        "expiresAt": expires_at,
        "note": f'You\'re now subscribed to "reply" events of "watch-post" until {expires_at} as schedule "{task_id}:subscription".',
    }


async def test_get_schedule_and_end_schedule_act_on_a_subscription(
    clock: FakeClock,
) -> None:
    forum = await connect_forum()
    delegated = await delegate_post(forum.requester)
    schedule_id = delegated["subscription"]["scheduleId"]
    await settle()

    await forum.executor.dispatch(construct_reply("r1"))
    await settle()
    checked = parse(
        await run_tool(forum.requester, "get_schedule", {"scheduleId": schedule_id})
    )
    await run_tool(forum.requester, "end_schedule", {"scheduleId": schedule_id})
    await settle()

    assert (
        checked["scheduleId"],
        checked["agent"],
        checked["status"],
        checked["expiresAt"],
        checked["runs"],
    ) == (schedule_id, "forum", "active", NEAR_EXPIRY, 1)
    assert [(each["taskId"], each["status"]) for each in checked["finished"]] == [
        (f"{schedule_id}:1", "completed")
    ]
    assert forum.watcher.stopped == ["ended"]
