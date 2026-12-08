from dataclasses import dataclass, field
from datetime import UTC, datetime

from agentjam._downloads import TextRef
from agentjam._errors import AgentJamError
from agentjam._principals import resolve_chain_principal
from agentjam._protocol import (
    ArtifactEnvelope,
    AttachmentRef,
    ProposeEnvelope,
    RecappedArtifactRef,
    RecurEnvelope,
    TaskRecapRef,
    TaskRef,
    UpdateEnvelope,
)
from agentjam._types import (
    FollowUp,
    HistoryPage,
    HistoryQuery,
    JsonObject,
    PastTask,
    RecapOmission,
    TaskStatus,
)

ENDED: frozenset[TaskStatus] = frozenset({"completed", "failed", "canceled"})
MAX_RECAPPED_UPDATES = 20
MAX_RECAPPED_ARTIFACTS = 20
MAX_INLINE_TEXT = 20_000
MAX_INLINE_RECAP = 100_000
TEXT_PREVIEW_LENGTH = 2_000
DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100


def create_timestamp() -> str:
    return datetime.now(UTC).isoformat()


def list_latest(artifacts: list[RecappedArtifactRef]) -> list[RecappedArtifactRef]:
    """Lists the latest artifact under each key and every unkeyed one, newest first, as recaps do."""
    latest = [
        artifact
        for index, artifact in enumerate(artifacts)
        if artifact.key is None
        or all(later.key != artifact.key for later in artifacts[index + 1 :])
    ]

    return latest[::-1]


def inline_texts(artifacts: list[RecappedArtifactRef]) -> list[RecappedArtifactRef]:
    """Keeps each text artifact whole while it fits its own cap and what's left of the recap's, in order, and previews
    the rest by their first characters, setting `truncated` on any cut short, as recaps do."""
    remaining = MAX_INLINE_RECAP
    inlined = []
    for artifact in artifacts:
        if artifact.text is None:
            inlined.append(artifact)
            continue

        length = len(artifact.text)
        update: dict[str, object] = {"length": length}
        if length <= MAX_INLINE_TEXT and length <= remaining:
            remaining -= length
        elif length > TEXT_PREVIEW_LENGTH:
            update |= {"text": artifact.text[:TEXT_PREVIEW_LENGTH], "truncated": True}

        inlined.append(artifact.model_copy(update=update))

    return inlined


def list_omitted_revisions(
    artifacts: list[RecappedArtifactRef], latest: list[RecappedArtifactRef]
) -> list[RecapOmission]:
    """Lists how many revisions of each artifact in `latest` a recap leaves out: its earlier ones, or all past the cap."""
    omitted = []
    for index, artifact in enumerate(latest):
        revisions = (
            1
            if artifact.key is None
            else sum(other.key == artifact.key for other in artifacts)
        )
        count = revisions - 1 if index < MAX_RECAPPED_ARTIFACTS else revisions
        if count > 0:
            omitted.append(
                RecapOmission(kind="artifact", name=artifact.name, count=count)
            )

    return omitted


def read_page_start(query: HistoryQuery) -> int:
    """Reads where a page of history starts from the cursor of the page before it.

    Raises:
        AgentJamError: If the cursor or page size is invalid.
    """
    limit = DEFAULT_PAGE_SIZE if query.limit is None else query.limit
    if not 1 <= limit <= MAX_PAGE_SIZE:
        raise AgentJamError(
            f"A history page holds 1 to {MAX_PAGE_SIZE} tasks, not {limit}"
        )

    cursor = query.cursor
    if cursor is not None and not cursor.isdecimal():
        raise AgentJamError(f'Unknown history cursor "{cursor}"')

    return 0 if cursor is None else int(cursor)


@dataclass(kw_only=True)
class RecordedTask:
    """A one-off task or schedule run the relay routed, with each of its artifacts by id in the order they started.

    Its updates hold the latest text of each update by key, in the order the keys first appeared.
    """

    executor: str
    requester: str
    id: str
    text: str
    skill: str | None
    input: JsonObject | None
    attachments: list[AttachmentRef] | None
    principal: str
    created_at: str
    follow_up: FollowUp | None = None
    schedule_id: str | None = None
    run: int | None = None
    status: TaskStatus = "proposed"
    error: str | None = None
    updates: dict[str, str] = field(default_factory=dict)
    artifacts: dict[str, RecappedArtifactRef] = field(default_factory=dict)
    ended_at: str | None = None

    def recap(self) -> TaskRecapRef:
        artifacts = [*self.artifacts.values()]
        latest = list_latest(artifacts)
        updates = [*self.updates.values()][-MAX_RECAPPED_UPDATES:]
        dropped_updates = len(self.updates) - len(updates)
        omitted_updates = (
            [RecapOmission(kind="update", count=dropped_updates)]
            if dropped_updates
            else []
        )

        return TaskRecapRef(
            task_id=self.id,
            requester=self.requester,
            text=self.text,
            skill=self.skill,
            input=self.input,
            attachments=self.attachments,
            status=self.status,
            error=self.error,
            updates=updates,
            artifacts=inline_texts(latest[:MAX_RECAPPED_ARTIFACTS]),
            history=[],
            omitted=[*list_omitted_revisions(artifacts, latest), *omitted_updates],
            follow_up=self.follow_up,
            created_at=self.created_at,
            ended_at=self.ended_at,
        )

    def construct_past_task(self) -> PastTask:
        return PastTask(
            requester=self.requester,
            id=self.id,
            run=self.run,
            skill=self.skill,
            status=self.status,
            has_result=bool(self.artifacts),
            created_at=datetime.fromisoformat(self.created_at),
            ended_at=None
            if self.ended_at is None
            else datetime.fromisoformat(self.ended_at),
        )

    def is_in_history_of(self, anchor: "RecordedTask") -> bool:
        """Whether this task is in the history of `anchor`: an earlier run of its schedule, or an earlier one-off of
        its skill for the same human."""
        if self.status not in ENDED:
            return False

        if anchor.schedule_id is not None:
            return (
                self.schedule_id == anchor.schedule_id
                and self.requester == anchor.requester
            )

        return (
            self.schedule_id is None
            and self.executor == anchor.executor
            and self.skill == anchor.skill
            and self.principal == anchor.principal
        )


class TaskHistory:
    """Records the one-off tasks and schedule runs a relay routes, so it can recap an ended one for the follow-ups that
    name it, and list and recall them as task history."""

    def __init__(self) -> None:
        self._tasks: dict[tuple[str, str], RecordedTask] = {}

    def recap_followed(self, proposal: ProposeEnvelope) -> TaskRecapRef | None:
        """Recaps the ended task a proposal follows up on, when its requester proposed it to the same executor."""
        if proposal.follows is None:
            return None

        task = self._tasks.get((proposal.sender, proposal.follows))
        if task is None or task.executor != proposal.to or task.status not in ENDED:
            return None

        return task.recap()

    def propose(self, proposal: ProposeEnvelope) -> None:
        """Starts recording a one-off task once it's proposed, along with where it stands in its follow-up chain."""
        if proposal.cron or proposal.trigger or proposal.prepare:
            return

        previous = proposal.previous
        follow_up = None
        if previous is not None:
            chain = previous.follow_up
            follow_up = FollowUp(
                previous=previous.task_id,
                root=previous.task_id if chain is None else chain.root,
                round=1 if chain is None else chain.round + 1,
            )

        self._tasks[(proposal.sender, proposal.id)] = RecordedTask(
            executor=proposal.to,
            requester=proposal.sender,
            id=proposal.id,
            text=proposal.text,
            skill=proposal.skill,
            input=proposal.input,
            attachments=proposal.attachments,
            principal=resolve_chain_principal(proposal.principal, proposal.sender),
            created_at=create_timestamp(),
            follow_up=follow_up,
        )

    def recur(self, run: RecurEnvelope) -> None:
        """Starts recording a schedule's run once the relay starts it."""
        if (run.sender, run.task_id) in self._tasks:
            return

        self._tasks[(run.sender, run.task_id)] = RecordedTask(
            executor=run.to,
            requester=run.sender,
            id=run.task_id,
            text=run.text,
            skill=run.skill,
            input=run.input,
            attachments=run.attachments,
            principal=resolve_chain_principal(run.principal, run.sender),
            created_at=create_timestamp(),
            schedule_id=run.schedule_id,
            run=run.run,
            status="working",
        )

    def list_page(
        self, executor: str, anchor: TaskRef, query: HistoryQuery
    ) -> HistoryPage:
        """Lists a page of the ended tasks in the history of the task `anchor` that `executor` ran, newest first.

        Raises:
            AgentJamError: If `executor` didn't run `anchor`, or `query` is invalid.
        """
        start = read_page_start(query)
        end = start + (DEFAULT_PAGE_SIZE if query.limit is None else query.limit)
        current = self._find_executed(executor, anchor)
        tasks = [*self._tasks.values()]
        earlier = [
            task
            for task in tasks[: tasks.index(current)]
            if task.is_in_history_of(current)
        ][::-1]

        return HistoryPage(
            tasks=[task.construct_past_task() for task in earlier[start:end]],
            next=str(end) if end < len(earlier) else None,
        )

    def recall(self, executor: str, task: TaskRef) -> TaskRecapRef:
        """Recaps a task `executor` ran.

        Raises:
            AgentJamError: If `executor` didn't run the task.
        """
        return self._find_executed(executor, task).recap()

    def read_text(self, agent: str, text: TextRef) -> str:
        """Reads a text artifact of a task `agent` is a party to whole.

        Raises:
            AgentJamError: If `agent` isn't a party to the task, or the task delivered no such text.
        """
        ref = text.task
        task = self._tasks.get((ref.requester, ref.task_id))
        is_party = agent == ref.requester or (
            task is not None and agent == task.executor
        )
        artifact = None if task is None else task.artifacts.get(text.artifact_id)
        if not is_party or artifact is None or artifact.text is None:
            raise AgentJamError(
                f'Task "{ref.task_id}" of "{ref.requester}" has no text artifact {text.artifact_id} that "{agent}" can read'
            )

        return artifact.text

    def start(self, requester: str, id: str) -> None:
        task = self._tasks.get((requester, id))
        if task is not None:
            task.status = "working"

    def update(self, update: UpdateEnvelope) -> None:
        """Records an update, replacing the text of an earlier one with its key."""
        task = self._tasks.get((update.to, update.task_id))
        if task is not None:
            text = f"{update.group}: {update.text}" if update.group else update.text
            task.updates[update.key or update.id] = text

    def deliver(self, artifact: ArtifactEnvelope) -> None:
        """Records a chunk of an artifact, joining a text artifact's chunks and keeping a file's link once it's whole."""
        task = self._tasks.get((artifact.to, artifact.task_id))
        if task is None:
            return

        recorded = task.artifacts.get(artifact.artifact_id) or RecappedArtifactRef(
            artifact_id=artifact.artifact_id, kind=artifact.kind
        )
        fields = {
            "name": artifact.name,
            "mime_type": artifact.mime_type,
            "key": artifact.key,
            "url": artifact.url,
            "size": artifact.size,
        }
        update = {name: value for name, value in fields.items() if value is not None}
        if artifact.kind == "text":
            update["text"] = (recorded.text or "") + artifact.chunk

        task.artifacts[artifact.artifact_id] = recorded.model_copy(update=update)

    def end(
        self, requester: str, id: str, status: TaskStatus, error: str | None = None
    ) -> None:
        task = self._tasks.get((requester, id))
        if task is None or task.status in ENDED:
            return

        task.status = status
        task.error = error
        task.ended_at = create_timestamp()

    def _find_executed(self, executor: str, ref: TaskRef) -> RecordedTask:
        task = self._tasks.get((ref.requester, ref.task_id))
        if task is None or task.executor != executor:
            raise AgentJamError(
                f'"{executor}" didn\'t run task "{ref.task_id}" for "{ref.requester}"'
            )

        return task

    def forget(self, requester: str, id: str) -> None:
        """Forgets a proposal its executor turned down, which never became a task."""
        task = self._tasks.get((requester, id))
        if task is not None and task.status == "proposed":
            del self._tasks[(requester, id)]
