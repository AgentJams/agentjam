import asyncio
from collections.abc import Sequence

from agentjam._agent_support import (
    MAX_ATTACHMENTS,
    MAX_TASK_PAGE,
    NO_DISPUTES,
    NO_FILE_ARTIFACTS,
    NO_HISTORY,
    NO_RECALL,
    NO_REVIEWS,
    NO_SCHEDULES,
    NO_TASK_LIST,
    NO_TASKS,
    NO_UPLOADS,
)
from agentjam._attachments import (
    AttachmentEntry,
    AttachmentSource,
    ForwardedFile,
    assert_attachment_total,
    construct_attachment_entry,
)
from agentjam._downloads import FileReceiver, FileRef, TextRef
from agentjam._errors import AgentJamError
from agentjam._files import UploadSource
from agentjam._protocol import (
    AttachmentRef,
    ListedSchedule,
    ScheduleAmendment,
    ScheduleReport,
    TaskRef,
    TaskView,
    WatchedSchedule,
)
from agentjam._recaps import recap_from_wire
from agentjam._relay.base import (
    Connection,
    CredentialChannel,
    DisputingConnection,
    Draft,
    FileLinkingConnection,
    OverseeingConnection,
    PayingConnection,
    ReviewingConnection,
    TaskListingConnection,
    TaskRecallingConnection,
    TextReadingConnection,
    TriggerListing,
    TriggerListingConnection,
    UploadingConnection,
)
from agentjam._relay.grants import OAuthChannel, OAuthHoldingChannel
from agentjam._signals import Signal
from agentjam._tasks.serial import retrieve
from agentjam._types import (
    AutoReloadSettings,
    CreditAccount,
    Dispute,
    HistoryPage,
    HistoryQuery,
    Review,
    ReviewDraft,
    ReviewPage,
    ReviewQuery,
    ScheduleFollowUp,
    TaskPage,
    TaskQuery,
    TaskRecap,
    TaskSummary,
)


def get_oauth_channel(connection: Connection) -> OAuthChannel | None:
    credentials = connection.credentials

    return credentials.oauth if isinstance(credentials, OAuthHoldingChannel) else None


def assert_grant_vault(connection: Connection, name: str) -> None:
    if get_oauth_channel(connection) is None:
        raise AgentJamError(
            f"The relay {name} connects to holds no OAuth grants, so it can't run OAuth connections"
        )


class RelaySession:
    """An agent's connection to its relay, which callers await before it opens and which refuses what the relay doesn't offer."""

    def __init__(self, name: str, max_buffered_bytes: int) -> None:
        self._name = name
        self.files = FileReceiver(max_buffered_bytes, self.link_file, self.read_text)
        # Invariant: `link` is set exactly when `connection` resolves.
        self.link: Connection | None = None
        self._connection: asyncio.Future[Connection] = (
            asyncio.get_running_loop().create_future()
        )
        self._connection.add_done_callback(retrieve)

    def open(self, connection: Connection) -> None:
        self.link = connection
        self._connection.set_result(connection)

    def fail(self, error: BaseException) -> None:
        if isinstance(error, Exception):
            self._connection.set_exception(error)
        else:
            self._connection.cancel()

    async def get_connection(self) -> Connection:
        return await asyncio.shield(self._connection)

    async def link_file(self, file: FileRef) -> str:
        connection = await self.get_connection()
        if not isinstance(connection, FileLinkingConnection):
            raise AgentJamError(
                f"The relay can't renew the link to {file.kind} {file.id}"
            )

        return await connection.link_file(file)

    async def read_text(self, text: TextRef) -> str:
        connection = await self.get_connection()
        if not isinstance(connection, TextReadingConnection):
            raise AgentJamError(
                f"The relay can't read text artifact {text.artifact_id} whole"
            )

        return await connection.read_text(text)

    async def post(self, draft: Draft) -> None:
        connection = await self.get_connection()
        await connection.send(draft)

    async def close(self) -> None:
        connection = await self.get_connection()
        await connection.close()

    def find_oauth_channel(self, provider: str) -> OAuthChannel:
        channel = None if self.link is None else get_oauth_channel(self.link)
        if channel is None:
            raise AgentJamError(
                f'The relay "{self._name}" connects to holds no OAuth grants, so its {provider} connection can\'t run'
            )

        return channel

    def find_channel(self, provider: str) -> CredentialChannel:
        channel = None if self.link is None else self.link.credentials
        if channel is None:
            raise AgentJamError(
                f'The relay "{self._name}" connects to holds no credentials, so its {provider} secret connection can\'t reach one'
            )

        return channel

    async def rate(self, draft: ReviewDraft) -> Review:
        connection = await self.get_connection()
        if not isinstance(connection, ReviewingConnection):
            raise AgentJamError(NO_REVIEWS)

        return await connection.rate(draft)

    async def list_reviews(self, name: str, query: ReviewQuery) -> ReviewPage:
        connection = await self.get_connection()
        if not isinstance(connection, ReviewingConnection):
            raise AgentJamError(NO_REVIEWS)

        return await connection.reviews(name, query)

    async def dispute(self, task_id: str, reason: str) -> Dispute:
        connection = await self.get_connection()
        if not isinstance(connection, DisputingConnection):
            raise AgentJamError(NO_DISPUTES)

        return await connection.dispute(task_id, reason)

    async def top_up(self, amount_cents: int) -> CreditAccount:
        connection = await self.get_connection()
        if not isinstance(connection, PayingConnection):
            raise AgentJamError("Pass payments to connect() to buy credits")

        return await connection.top_up(amount_cents)

    async def set_auto_reload(self, settings: AutoReloadSettings) -> CreditAccount:
        connection = await self.get_connection()
        if not isinstance(connection, PayingConnection):
            raise AgentJamError("Pass payments to connect() to set up auto-reload")

        return await connection.set_auto_reload(settings)

    async def list_tasks(self, query: TaskQuery) -> TaskPage:
        connection = await self.get_connection()
        if not isinstance(connection, TaskListingConnection):
            raise AgentJamError(NO_TASK_LIST)

        return await connection.tasks(query)

    async def list_every(self, query: TaskQuery) -> list[TaskSummary]:
        summaries: list[TaskSummary] = []
        cursor: str | None = None

        while True:
            paged = query.model_copy(update={"cursor": cursor, "limit": MAX_TASK_PAGE})
            page = await self.list_tasks(paged)
            summaries.extend(page.tasks)
            cursor = page.next
            if not cursor:
                return summaries

    async def recall_task(self, task: TaskRef) -> TaskRecap:
        connection = await self.get_connection()
        if not isinstance(connection, TaskRecallingConnection):
            raise AgentJamError(NO_RECALL)

        return recap_from_wire(await connection.recall(task), self.files)

    async def list_history(self, anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        connection = await self.get_connection()
        if not isinstance(connection, TaskRecallingConnection):
            raise AgentJamError(NO_HISTORY)

        return await connection.history(anchor, query)

    async def get_overseeing_connection(
        self, refusal: str = NO_SCHEDULES
    ) -> OverseeingConnection:
        connection = await self.get_connection()
        if not isinstance(connection, OverseeingConnection):
            raise AgentJamError(refusal)

        return connection

    async def inspect_task(self, task_id: str) -> TaskView:
        connection = await self.get_overseeing_connection(NO_TASKS)

        return await connection.inspect_task(task_id)

    async def inspect_schedule(self, schedule_id: str) -> ScheduleReport:
        connection = await self.get_overseeing_connection()

        return await connection.inspect_schedule(schedule_id)

    async def list_schedules(self) -> list[ListedSchedule]:
        connection = await self.get_overseeing_connection()

        return await connection.list_schedules()

    async def list_runs(self, schedule_id: str, query: HistoryQuery) -> HistoryPage:
        connection = await self.get_overseeing_connection()

        return await connection.list_runs(schedule_id, query)

    async def update_follow_up(
        self, schedule_id: str, then: ScheduleFollowUp | None
    ) -> ScheduleAmendment:
        connection = await self.get_overseeing_connection()

        return await connection.update_follow_up(schedule_id, then)

    async def list_triggers(
        self, watching: list[WatchedSchedule]
    ) -> TriggerListing | None:
        connection = await self.get_connection()
        if not isinstance(connection, TriggerListingConnection):
            return None

        return await connection.triggers(watching)

    async def upload_artifact(self, source: UploadSource, signal: Signal) -> str:
        connection = await self.get_connection()
        if not isinstance(connection, UploadingConnection):
            raise AgentJamError(NO_FILE_ARTIFACTS)

        return await connection.upload(source, signal)

    async def upload_attachments(
        self, sources: Sequence[AttachmentSource] | None
    ) -> list[AttachmentRef] | None:
        if not sources:
            return None

        if len(sources) > MAX_ATTACHMENTS:
            raise AgentJamError(
                f"Attach at most {MAX_ATTACHMENTS} files, not {len(sources)}"
            )

        connection = await self.get_connection()
        if not isinstance(connection, UploadingConnection):
            raise AgentJamError(NO_UPLOADS)

        entries = [await construct_attachment_entry(source) for source in sources]
        assert_attachment_total(entries)

        async def construct_ref(entry: AttachmentEntry) -> AttachmentRef:
            if isinstance(entry, ForwardedFile):
                return entry.ref

            return AttachmentRef(attachment_id=await connection.upload(entry))

        return list(await asyncio.gather(*map(construct_ref, entries)))
