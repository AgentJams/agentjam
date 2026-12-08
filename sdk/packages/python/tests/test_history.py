import asyncio
import contextlib
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    Cron,
    HistoryPage,
    IncomingTask,
    MemoryRelay,
    PastTask,
    Proposal,
    Skill,
    SkillContext,
    TaskRecap,
    TaskRef,
    TaskRejectedError,
    Trigger,
    TriggerActivation,
    TriggerChoice,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
    Verdict,
    accept,
    reject,
)
from agentjam._protocol import RecappedArtifactRef, TaskRecapRef
from agentjam._types import HistoryQuery, RecappedText, TaskStatus
from tests.helpers import launch, sleep, start_first_runs_right_away, wait_until
from tests.scripted_relay import ScriptedRelay

PAGE = HistoryPage(
    tasks=[
        PastTask(
            requester="alice",
            id="logo-1",
            skill="logo",
            status="completed",
            has_result=True,
            created_at=datetime(2026, 1, 5, 8, tzinfo=UTC),
            ended_at=datetime(2026, 1, 5, 8, 1, tzinfo=UTC),
        )
    ],
    next="cursor-2",
)

RECAP = TaskRecapRef(
    task_id="logo-1",
    requester="alice",
    text="Logo",
    skill="logo",
    status="completed",
    updates=[],
    artifacts=[
        RecappedArtifactRef(artifact_id="a1", kind="text", text="Design for alice")
    ],
    history=[],
    created_at="2026-01-05T08:00:00.000Z",
    ended_at="2026-01-05T08:01:00.000Z",
)


async def test_history_lists_the_relays_page_of_the_tasks_before_this_one_for_recall_task_to_recap() -> (
    None
):
    network = ScriptedRelay()
    anchors: list[tuple[TaskRef, HistoryQuery]] = []
    listed: asyncio.Future[tuple[HistoryPage, TaskRecap]] = (
        asyncio.get_running_loop().create_future()
    )

    async def answer_history(anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        anchors.append((anchor, query))

        return PAGE

    async def answer_recall(task: TaskRef) -> TaskRecapRef:
        return RECAP

    async def design(task: IncomingTask, agent: Agent) -> None:
        found = await task.list_history(limit=1)
        [past] = found.tasks
        recalled = await agent.recall_task(
            TaskRef(requester=past.requester, task_id=past.id)
        )

        listed.set_result((found, recalled))

    network.history = answer_history
    network.recall = answer_recall
    await launch("designer", network=network, on_task=design)

    alice = await launch("alice", network=network)
    task = await alice.propose("designer", "List logos")
    await task.result()
    found, recalled = await listed

    assert anchors == [
        (TaskRef(requester="alice", task_id=task.id), HistoryQuery(limit=1))
    ]
    assert found == PAGE
    assert recalled.id == "logo-1"
    assert [
        artifact.text
        for artifact in recalled.artifacts
        if isinstance(artifact, RecappedText)
    ] == ["Design for alice"]
    assert recalled.ended_at == datetime(2026, 1, 5, 8, 1, tzinfo=UTC)


LOGO = Skill(name="logo", description="Designs a logo")

ICON = Skill(name="icon", description="Designs an icon")


def construct_watch(fires: list[Callable[[TriggerEvent], Awaitable[None]]]) -> Skill:
    """A "watch" skill whose "new-post" trigger adds each schedule's fire function to `fires`."""

    def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        fires.append(context.fire)

        return TriggerActivation(stop=lambda reason: None)

    trigger = Trigger(
        description="Fires for each new post",
        config={"type": "object"},
        on_schedule_active=activate,
    )

    return Skill(
        name="watch", description="Reports new posts", triggers={"new-post": trigger}
    )


async def design_logo(requester: Agent, text: str) -> str:
    """Has `requester` propose a logo to "designer" and returns the task's id once it completes."""
    task = await requester.propose("designer", text, skill="logo")
    await task.result()

    return task.id


def list_recapped_texts(recap: TaskRecap | None) -> list[str]:
    artifacts = [] if recap is None else recap.artifacts

    return [
        artifact.text for artifact in artifacts if isinstance(artifact, RecappedText)
    ]


async def test_memory_relay_lists_the_ended_one_offs_of_the_skill_for_the_same_human_for_recall_task() -> (
    None
):
    network = MemoryRelay()
    listed: asyncio.Future[tuple[HistoryPage, TaskRecap]] = (
        asyncio.get_running_loop().create_future()
    )

    def screen(proposal: Proposal, context: SkillContext) -> Verdict:
        return reject("Busy") if proposal.text == "Rejected" else accept()

    async def design(task: IncomingTask, agent: Agent) -> str:
        if task.text != "Latest":
            return f"Design for {task.text}"

        found = await task.list_history()
        past = found.tasks[0]
        recalled = await agent.recall_task(
            TaskRef(requester=past.requester, task_id=past.id)
        )
        listed.set_result((found, recalled))

        return "Done"

    await launch(
        "designer",
        network=network,
        skills=[LOGO, ICON],
        on_proposal=screen,
        on_task=design,
    )
    alice = await launch("alice", network=network)
    bob = await launch("bob", network=network)
    first = await design_logo(alice, "First")
    second = await design_logo(alice, "Second")
    await design_logo(bob, "Bob's")
    await (await alice.propose("designer", "Icon", skill="icon")).result()
    with contextlib.suppress(TaskRejectedError):
        await alice.propose("designer", "Rejected", skill="logo")
    await design_logo(alice, "Latest")
    found, recalled = await listed

    assert [(task.requester, task.id, task.skill) for task in found.tasks] == [
        ("alice", second, "logo"),
        ("alice", first, "logo"),
    ]
    assert all(task.status == "completed" and task.has_result for task in found.tasks)
    assert found.next is None
    assert recalled.id == second
    assert list_recapped_texts(recalled) == ["Design for Second"]


async def test_memory_relay_lists_the_ended_runs_of_the_schedule_which_last_run_recaps() -> (
    None
):
    network = MemoryRelay()
    fires: list[Callable[[TriggerEvent], Awaitable[None]]] = []
    found: asyncio.Future[tuple[HistoryPage, TaskRecap | None]] = (
        asyncio.get_running_loop().create_future()
    )

    async def report(task: IncomingTask, agent: Agent) -> str:
        if task.run != 3:
            return f"Report {task.run}"

        found.set_result((await task.list_history(), await task.last_run()))

        return "Done"

    await launch(
        "reporter", network=network, skills=[construct_watch(fires)], on_task=report
    )
    alice = await launch("alice", network=network)
    schedule = await alice.schedule(
        "reporter",
        "Report new posts",
        skill="watch",
        trigger=TriggerChoice(name="new-post", config={}),
    )
    await wait_until(lambda: len(fires) == 1)
    for id in ("p1", "p2", "p3"):
        await fires[0](TriggerEvent(id=id, summary=f"Post {id}"))
        await sleep(0.01)
    history, last = await found
    await schedule.end()

    assert [(task.run, task.status) for task in history.tasks] == [
        (2, "completed"),
        (1, "completed"),
    ]
    assert list_recapped_texts(last) == ["Report 2"]


async def test_memory_relay_pages_through_the_history_with_each_pages_cursor() -> None:
    network = MemoryRelay()
    pages: asyncio.Future[tuple[HistoryPage, HistoryPage]] = (
        asyncio.get_running_loop().create_future()
    )

    async def design(task: IncomingTask, agent: Agent) -> str:
        if task.text != "Latest":
            return "Design"

        first = await task.list_history(limit=1)
        assert first.next is not None
        second = await task.list_history(cursor=first.next, limit=1)
        pages.set_result((first, second))

        return "Done"

    await launch("designer", network=network, skills=[LOGO], on_task=design)
    alice = await launch("alice", network=network)
    older = await design_logo(alice, "Older")
    newer = await design_logo(alice, "Newer")
    await design_logo(alice, "Latest")
    first, second = await pages

    assert [task.id for task in first.tasks] == [newer]
    assert [task.id for task in second.tasks] == [older]
    assert second.next is None


async def test_memory_relay_refuses_to_recall_a_task_the_agent_didnt_run() -> None:
    network = MemoryRelay()
    await launch(
        "designer", network=network, skills=[LOGO], on_task=lambda task, agent: "Logo"
    )
    alice = await launch("alice", network=network)
    intruder = await launch("intruder", network=network)
    task_id = await design_logo(alice, "Logo")

    with pytest.raises(AgentJamError) as refused:
        await intruder.recall_task(TaskRef(requester="alice", task_id=task_id))

    assert str(refused.value) == f'"intruder" didn\'t run task "{task_id}" for "alice"'


def construct_past_run(id: str, status: TaskStatus) -> PastTask:
    return PastTask(
        requester="alice",
        id=id,
        status=status,
        has_result=status == "completed",
        created_at=datetime(2026, 1, 5, 8, tzinfo=UTC),
    )


async def recall_last_run(
    network: ScriptedRelay, *, scheduled: bool
) -> TaskRecap | None:
    """Has "reporter" run one task from alice on `network`, `scheduled` daily or not, and returns its `last_run()`."""
    recalled: asyncio.Future[TaskRecap | None] = (
        asyncio.get_running_loop().create_future()
    )

    async def report(task: IncomingTask, agent: Agent) -> None:
        recalled.set_result(await task.last_run())

    await launch("reporter", network=network, on_task=report)
    alice = await launch("alice", network=network)
    if not scheduled:
        await (await alice.propose("reporter", "Weekly digest")).result()

        return await recalled

    start_first_runs_right_away()
    schedule = await alice.schedule(
        "reporter", "Daily digest", cron=Cron(expression="0 9 * * *")
    )
    found = await recalled
    await sleep(0.01)
    await schedule.end()

    return found


async def test_last_run_recaps_the_most_recent_completed_run_paging_past_the_others() -> (
    None
):
    network = ScriptedRelay()
    queries: list[HistoryQuery] = []
    recalled: list[TaskRef] = []

    async def answer_history(anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        queries.append(query)
        if query.cursor is None:
            return HistoryPage(
                tasks=[construct_past_run("run-3", "failed")], next="cursor-2"
            )

        return HistoryPage(tasks=[construct_past_run("run-2", "completed")])

    async def answer_recall(task: TaskRef) -> TaskRecapRef:
        recalled.append(task)

        return RECAP.model_copy(update={"task_id": "run-2"})

    network.history = answer_history
    network.recall = answer_recall

    last = await recall_last_run(network, scheduled=True)

    assert last is not None
    assert (last.id, last.status) == ("run-2", "completed")
    assert queries == [
        HistoryQuery(limit=100),
        HistoryQuery(cursor="cursor-2", limit=100),
    ]
    assert recalled == [TaskRef(requester="alice", task_id="run-2")]


async def test_last_run_is_none_when_no_earlier_run_completed() -> None:
    network = ScriptedRelay()

    async def answer_history(anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        return HistoryPage(tasks=[construct_past_run("run-1", "failed")])

    network.history = answer_history

    assert await recall_last_run(network, scheduled=True) is None


async def test_last_run_is_none_for_a_task_that_isnt_a_run_without_listing_history() -> (
    None
):
    network = ScriptedRelay()
    queries: list[HistoryQuery] = []

    async def answer_history(anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        queries.append(query)

        return PAGE

    network.history = answer_history

    assert await recall_last_run(network, scheduled=False) is None
    assert queries == []
