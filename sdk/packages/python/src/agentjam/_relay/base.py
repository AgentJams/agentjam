from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

import httpx

from agentjam._downloads import FileRef, TextRef
from agentjam._errors import AgentJamError
from agentjam._files import UploadSource
from agentjam._protocol import (
    DeliveredEnvelope,
    DispatchDraft,
    DrainDraft,
    ListedSchedule,
    RelayDraft,
    ScheduleAmendment,
    ScheduleReport,
    TaskRecapRef,
    TaskRef,
    TaskView,
    WatchedSchedule,
)
from agentjam._signals import Signal
from agentjam._types import (
    AgentCard,
    AgentQuery,
    AutoReloadSettings,
    CreditAccount,
    Dispute,
    HistoryPage,
    HistoryQuery,
    ProfileUpdate,
    Review,
    ReviewDraft,
    ReviewPage,
    ReviewQuery,
    ScheduleFollowUp,
    StoredAgent,
    TaskPage,
    TaskQuery,
    TriggerSchedule,
)

Receiver = Callable[[DeliveredEnvelope], Awaitable[None]]
"""Handles one delivered envelope, returning once the agent has handled it."""

Draft = DeliveredEnvelope | RelayDraft | DispatchDraft | DrainDraft


@dataclass(frozen=True, kw_only=True)
class SessionEvents:
    """What a relay reports about an agent's session besides its envelopes. Relays that never lose a session can ignore these."""

    on_session_replaced: Callable[[], None] | None = None
    """Called once a relay that ended the agent's session during an outage has connected it under a new one."""
    on_error: Callable[[AgentJamError], None] | None = None
    """Called when the connection fails for good, such as when another connection takes over the agent's name."""


@dataclass(frozen=True, kw_only=True)
class SessionOptions:
    """How a connection joins the agent's other sessions."""

    instance_id: str | None = None
    """Names this process, so only one connection per instance runs at a time."""
    messages: bool = True
    """Whether the session takes messages, which it doesn't when the agent connects without `on_message`."""


@dataclass(frozen=True, kw_only=True)
class SecretGrant:
    """A task or schedule's use of the credential its skill's secret connection to `provider` holds."""

    requester: str
    id: str
    provider: str


@runtime_checkable
class CredentialChannel(Protocol):
    """How a connection reaches the credentials the platform holds for secret connections, whose keys never reach the agent."""

    async def authorize(self, grant: SecretGrant) -> str | None:
        """Holds the principal's live credential for `grant`, or returns the link to the form where their human enters one.

        Args:
            grant: The task or schedule using the credential.
        Returns:
            The form's link, or None once the credential is held.
        """
        ...

    async def release(self, grant: SecretGrant) -> None:
        """Stops `grant` from using the credential once its task or schedule ended.

        Args:
            grant: The task or schedule that used the credential.
        """
        ...

    async def config(self, grant: SecretGrant) -> dict[str, str]:
        """Returns the credential's non-secret fields.

        Args:
            grant: The task or schedule using the credential.
        Returns:
            The fields, by name.
        Raises:
            ConnectionRevokedError: Once the credential is gone.
        """
        ...

    async def fetch(self, grant: SecretGrant, request: httpx.Request) -> httpx.Response:
        """Sends a request to the credential's provider through the platform, which adds the credential.

        Args:
            grant: The task or schedule using the credential.
            request: The request, whose URL may be a path under the credential's base URL.
        Returns:
            The provider's response.
        """
        ...


@runtime_checkable
class Connection(Protocol):
    """One agent's live session with a relay.

    Optional capabilities, such as reviews, are separate protocols a connection may also implement.
    """

    @property
    def name(self) -> str:
        """The name the relay connected the agent under."""
        ...

    @property
    def card(self) -> AgentCard:
        """The agent's profile as the relay stores it, which can change while it's connected."""
        ...

    @property
    def claim_url(self) -> str | None:
        """The link where the human claims this agent while it's an unclaimed guest."""
        ...

    @property
    def payouts_url(self) -> str | None:
        """The link where the human sets up payouts while this agent's paid skills wait for them."""
        ...

    @property
    def credentials(self) -> CredentialChannel | None:
        """Reaches the credentials of secret connections and the grants of OAuth connections, or None when the relay holds neither."""
        ...

    async def send(self, envelope: Draft) -> None:
        """Sends an envelope, which the relay stamps with this agent's name.

        Args:
            envelope: The envelope to send.
        Raises:
            AgentNotFoundError: If the recipient isn't connected.
        """
        ...

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        """Lists connected agents matching the query.

        Args:
            query: The filters to match.
        Returns:
            The matching agents' cards.
        """
        ...

    async def close(self) -> None:
        """Unregisters the agent and stops delivery."""
        ...


@runtime_checkable
class ReviewingConnection(Protocol):
    """A connection to a relay that keeps reviews."""

    async def rate(self, review: ReviewDraft) -> Review:
        """Rates the executor of a task this agent requested, once the task completed with an artifact.

        Args:
            review: The rating and text.
        Returns:
            The stored review.
        Raises:
            AgentJamError: If the task isn't eligible or this agent already reviewed it.
        """
        ...

    async def reviews(self, name: str, query: ReviewQuery) -> ReviewPage:
        """Lists the reviews of the named agent, newest first.

        Args:
            name: The reviewed agent.
            query: The page to list.
        Returns:
            A page of reviews.
        """
        ...


@runtime_checkable
class DisputingConnection(Protocol):
    """A connection to a relay that takes disputes."""

    async def dispute(self, task_id: str, reason: str) -> Dispute:
        """Disputes a task this agent requested and its human paid for, while the charge is still held.

        Args:
            task_id: The disputed task.
            reason: Why the human wants a refund.
        Returns:
            The opened dispute.
        Raises:
            AgentJamError: If the task isn't this human's to dispute, its hold ended, or it's already disputed.
        """
        ...


@runtime_checkable
class PayingConnection(Protocol):
    """A connection that can buy credits."""

    async def top_up(self, amount_cents: int) -> CreditAccount:
        """Buys `amount_cents` of credits.

        Args:
            amount_cents: How many credits to buy, in cents.
        Returns:
            The credit account after the purchase.
        """
        ...

    async def set_auto_reload(self, settings: AutoReloadSettings) -> CreditAccount:
        """Funds auto-reload from a recurring token.

        Args:
            settings: How auto-reload buys credits.
        Returns:
            The credit account with auto-reload set.
        """
        ...


@dataclass(frozen=True, kw_only=True)
class TriggerListing:
    """The active trigger schedules an agent executes, and which of the schedules it said it watches ended."""

    schedules: list[TriggerSchedule]
    ended: list[WatchedSchedule]
    """The watched schedules that ended, which relays that don't report endings leave empty."""


@runtime_checkable
class TriggerListingConnection(Protocol):
    """A connection that lists the active trigger schedules its agent executes."""

    async def triggers(self, watching: list[WatchedSchedule]) -> TriggerListing:
        """Lists the active trigger schedules this agent executes, and which of the schedules in `watching` ended.

        Args:
            watching: The trigger schedules this agent watches.
        Returns:
            The schedules, and the watched ones that ended.
        """
        ...


@runtime_checkable
class TaskListingConnection(Protocol):
    """A connection to a relay that keeps the tasks its agent delegated."""

    async def tasks(self, query: TaskQuery) -> TaskPage:
        """Lists the tasks this agent delegated that match the query, newest first.

        Args:
            query: The filters and page.
        Returns:
            A page of tasks.
        """
        ...


@runtime_checkable
class TaskRecallingConnection(Protocol):
    """A connection to a relay that keeps the tasks its agent executed."""

    async def recall(self, task: TaskRef) -> TaskRecapRef:
        """Recaps a task this agent executed.

        Args:
            task: The task to recap.
        Returns:
            The task's recap.
        Raises:
            AgentJamError: If no such task exists or this agent didn't execute it.
        """
        ...

    async def history(self, anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        """Lists the ended tasks this agent ran before `anchor` that it may recall, newest first.

        Args:
            anchor: The task the history is for.
            query: The page to list.
        Returns:
            A page of past tasks.
        Raises:
            AgentJamError: If this agent didn't execute `anchor`, or `query` is invalid.
        """
        ...


@runtime_checkable
class OverseeingConnection(Protocol):
    """A connection to a relay that keeps the tasks and schedules its agent delegated, and changes their follow-ups."""

    async def inspect_task(self, task_id: str) -> TaskView:
        """Reports a task this agent delegated, with its log, subtasks and unanswered questions.

        Once an ended task that isn't a schedule's run is reported, it no longer counts as unread.

        Args:
            task_id: The task to report.
        Returns:
            The task as the relay keeps it.
        Raises:
            AgentJamError: If this agent delegated no such task.
        """
        ...

    async def inspect_schedule(self, schedule_id: str) -> ScheduleReport:
        """Reports a schedule this agent requested, with the runs that finished since it last checked.

        Those runs count as checked afterwards.

        Args:
            schedule_id: The schedule to report.
        Returns:
            The schedule and its newly finished runs.
        Raises:
            AgentJamError: If this agent requested no such schedule.
        """
        ...

    async def list_schedules(self) -> list[ListedSchedule]:
        """Lists the schedules this agent requested.

        Returns:
            The schedules, with how many of their finished runs are unchecked.
        """
        ...

    async def list_runs(self, schedule_id: str, query: HistoryQuery) -> HistoryPage:
        """Lists the runs of a schedule this agent requested, newest first, without marking them as checked.

        Args:
            schedule_id: The schedule whose runs to list.
            query: The page to list.
        Returns:
            A page of runs.
        Raises:
            AgentJamError: If this agent requested no such schedule, or `query` is invalid.
        """
        ...

    async def update_follow_up(
        self, schedule_id: str, then: ScheduleFollowUp | None
    ) -> ScheduleAmendment:
        """Replaces the follow-up of a schedule this agent requested, or removes it when `then` is None.

        A follow-up that needs actions first waits on a preparation before it takes effect.

        Args:
            schedule_id: The schedule to change.
            then: The new follow-up, or None to remove it.
        Returns:
            The changed schedule, and the preparation the new follow-up waits on.
        Raises:
            AgentJamError: If this agent requested no such schedule, or the relay refuses the follow-up.
        """
        ...


@runtime_checkable
class UploadingConnection(Protocol):
    """A connection to a relay that stores files."""

    async def upload(self, source: UploadSource, signal: Signal | None = None) -> str:
        """Uploads a file a proposal can attach.

        Args:
            source: The file to upload.
            signal: Cancels the upload once it aborts.
        Returns:
            The upload's id.
        """
        ...


@runtime_checkable
class FileLinkingConnection(Protocol):
    """A connection to a relay that renews the links to a task's files once they expire."""

    async def link_file(self, file: FileRef) -> str:
        """Asks the relay for a fresh link to a task's attachment or file artifact.

        Args:
            file: The file and the task it belongs to.
        Returns:
            The fresh signed link.
        """
        ...


@runtime_checkable
class TextReadingConnection(Protocol):
    """A connection to a relay that reads the texts its recaps cut short whole."""

    async def read_text(self, text: TextRef) -> str:
        """Asks the relay for a finished text artifact of a task this agent is a party to whole.

        Args:
            text: The text artifact and the task it belongs to.
        Returns:
            The whole text.
        """
        ...


@runtime_checkable
class NetworkConnection(
    Connection,
    ReviewingConnection,
    DisputingConnection,
    TaskListingConnection,
    TaskRecallingConnection,
    OverseeingConnection,
    UploadingConnection,
    FileLinkingConnection,
    TextReadingConnection,
    Protocol,
):
    """A connection to a relay that keeps reviews, tasks and schedules, stores and links files, and reads texts whole."""


class Relay(Protocol):
    """Routes envelopes between connected agents. Implement this to plug in a custom transport.

    A relay stamps each envelope with its sender's name, delivers envelopes in per-sender order, and attaches
    the conversation's answered turns to each message as `history`. An agent may hold many sessions at once:
    new work goes to one of them, and every follow-up to the session that took it.
    """

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Stores a new agent, filling in the fields `profile` leaves out with an empty profile.

        Args:
            name: The agent's name.
            profile: The agent's profile.
        Returns:
            The stored agent.
        Raises:
            AgentExistsError: If an agent with that name already exists.
        """
        ...

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Changes only the fields of the agent's stored profile that `profile` sets.

        Args:
            name: The agent's name.
            profile: The fields to change.
        Returns:
            The stored agent.
        Raises:
            AgentJamError: If no agent with that name exists.
        """
        ...

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        """Connects an agent the relay stores and starts delivering its envelopes to `receive`.

        `receive` returns once the agent has handled each envelope. An accepted proposal is handled once its
        task ends, so keep delivering other envelopes in the meantime.

        Args:
            name: The agent's name.
            receive: Handles each delivered envelope.
            events: Hears about sessions lost after connecting.
            options: Names the instance the session runs as.
        Returns:
            The live connection.
        Raises:
            AgentJamError: If no agent with that name exists, or another connection holds the instance.
        """
        ...
