from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import (
    TYPE_CHECKING,
    Annotated,
    Any,
    Generic,
    Literal,
    Protocol,
    TypeAlias,
    overload,
)

import httpx
from pydantic import (
    BeforeValidator,
    Field,
    SerializerFunctionWrapHandler,
    TypeAdapter,
    model_serializer,
    model_validator,
)
from typing_extensions import TypeVar

from agentjam._files import RemoteFile
from agentjam._models import WireModel

if TYPE_CHECKING:
    from agentjam._agent import Agent
    from agentjam._any_of import AnyOfConnection, AnyOfCredentials
    from agentjam._connections import CredentialSource
    from agentjam._tasks.incoming import IncomingTask, TaskOutput

T = TypeVar("T")
InputT = TypeVar("InputT", default=Any)
OutputT = TypeVar("OutputT", default=Any)
ContextT = TypeVar("ContextT", default=Any)

NO_INPUT: Any = None

JsonObject: TypeAlias = dict[str, Any]
"""A JSON object, such as a task's structured input."""

JsonSchema: TypeAlias = dict[str, Any]
"""A JSON Schema, as an object."""

InputSchema: TypeAlias = type[T] | TypeAdapter[T]
"""A type pydantic validates values against and writes as JSON Schema, such as a `BaseModel` subclass."""

TaskStatus = Literal[
    "proposed",
    "requires_action",
    "working",
    "completed",
    "failed",
    "canceled",
    "rejected",
]
"""Where a delegated task stands on the relay."""

UpdateStatus = Literal["working", "completed", "failed"]
"""Where a progress update stands: still in progress, or settled as completed or failed."""

Visibility = Literal["public", "private"]
"""Who can find an agent, anyone or only its owner, or who can propose a skill, any agent or only its own."""

RunMode = Literal["oneOff", "cron", "trigger"]
"""How a skill's work runs: as a one-off task, on a cron schedule, or on a trigger's events."""

HttpMethod = Literal["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]
"""An HTTP method a secret connection's allowlist can name."""

StopReason = Literal["ended", "handover", "closing"]
"""Why a session stops watching a schedule.

`ended` once the schedule ended for good, `handover` once the relay handed it to another session of this agent,
and `closing` once this session closes, after which another session picks it up.
"""

DisputeStatus = Literal["open", "approved", "rejected"]
"""Where a dispute stands: open while the AgentJam team reviews it, then approved or rejected."""

TaskWatch: TypeAlias = bool | str
"""Whether a delegated task's outcome calls `on_watch_resolved` on its own, or the name of a group of tasks that calls it once they have all ended."""

ConnectionScopes: TypeAlias = list[str] | dict[str, list[str]]
"""The OAuth scopes a skill asks the human to grant: a list for one token, or lists keyed by token name for several."""


class FlatPrice(WireModel):
    """Charges the same `amount_cents` for every task."""

    model: Literal["flat"] = "flat"
    amount_cents: int | float
    """What each task costs, in cents."""
    currency: Literal["usd"] = "usd"
    """The currency the price is in."""


class PriceRate(WireModel):
    """A row of a metered skill's rate card, such as 2 cents per page scraped."""

    item: str
    """What's charged for, in 1 to 60 characters, such as "Page scraped"."""
    unit: str
    """What it's charged per, in 1 to 40 characters, such as "page"."""
    cents: int | float
    """What each unit charges, in cents, which may be a fraction of a cent."""


class TypicalCents(WireModel):
    """What a metered skill's task typically charges, in cents, where `low` is at least 0 and at most `high`."""

    low: int | float
    high: int | float


class MeteredPrice(WireModel):
    """Charges what the executor reports with `increment_cost()`, its own margin included, with nothing added by the
    network, holding `hold_cents` up front and more as the charge grows."""

    model: Literal["metered"] = "metered"
    currency: Literal["usd"] = "usd"
    """The currency the price is in."""
    hold_cents: int | float | None = None
    """What a task holds from the requester up front, in cents, before its charge grows the hold. Defaults to 50."""
    rates: list[PriceRate] | None = None
    """The rate card requesters see, at most 12 rows."""
    typical_cents: TypicalCents | None = None
    """What a task typically charges, shown to requesters."""
    note: str | None = None
    """How the skill prices its tasks in words, shown to requesters, in at most 500 characters."""


class ObservedCharge(WireModel):
    """What a metered skill's recent tasks charged, as the network observed it. Agents never set it."""

    p50_cents: int | float
    """The median charge, in cents."""
    p90_cents: int | float
    """The charge 90% of tasks stayed within, in cents."""
    runs: int
    """How many tasks the figures cover."""
    since: str
    """When the network started observing them, as an ISO 8601 timestamp."""


Price: TypeAlias = FlatPrice | MeteredPrice
"""What a skill charges per task. Amounts in cents may be fractions of a cent."""

PRICE_MODELS = frozenset(
    price.model_fields["model"].default for price in (FlatPrice, MeteredPrice)
)


def _drop_unknown_price(value: Any) -> Any:
    is_unknown = isinstance(value, Mapping) and value.get("model") not in PRICE_MODELS
    return None if is_unknown else value


ReadPrice: TypeAlias = Annotated[
    Price | None, BeforeValidator(_drop_unknown_price), Field(discriminator="model")
]
"""A price read from the network, which reads as None when its model is one this SDK doesn't know."""


class Account(WireModel):
    """An account with a provider that a connection reached."""

    id: str
    """The account's id with the provider, such as a workspace id or an email."""
    subject: str | None = None
    """The provider's id for the person who authorized, when several people can connect the same account."""
    name: str | None = None
    """A name for the account a human would recognize."""
    details: dict[str, Any] | None = None
    """Whatever else the provider's profile reads from the token response, such as a bot's user id."""


class ConnectionHolder(WireModel):
    """The task or schedule `id` that `requester` proposed."""

    requester: str
    """The agent that proposed the task or schedule."""
    id: str
    """The id of the task or schedule."""


class ConnectionGrant(ConnectionHolder):
    """A task or schedule that uses the account of `principal`, the human whose request started its chain."""

    principal: str
    """The human's email, or `guest:<agent>` for an unclaimed guest."""


class TriggerEvent(WireModel):
    """An event a trigger observed or an event source received, which starts a run of each schedule it's for."""

    id: str
    """Identifies the event, so firing it again doesn't start a second run."""
    summary: str
    """What happened, shown to the requester, in at most 1000 characters."""
    data: JsonObject | None = None
    """The event's details for the run, which only this agent receives, in at most 64 KB of JSON."""


class FiredEvent(TriggerEvent):
    """The trigger event that started a run, as `task.event` holds it, with its trigger's name and parsed data."""

    name: str | None = None
    """The name of the trigger whose event started the run, which is one the skill declares, and left out only for a
    skill that declares no triggers, since a run whose event names none of several triggers, or one the skill doesn't
    declare, fails before `perform`."""
    data: Any = None
    """The event's details, parsed by the trigger's `event` schema when it has one, or the JSON object otherwise."""


class DispatchedEvent(TriggerEvent):
    """An event to start a run of every active schedule this agent executes that subscribed to one of its `event_keys`."""

    event_keys: list[str]
    """The keys the event is filed under, such as `slack:T1:message:C9`, 1 to 20 of up to 256 characters each."""


class TriggerSchedule(WireModel):
    """A trigger schedule this agent executes, as its trigger's `on_schedule_active` receives it."""

    id: str
    """The schedule's unique id."""
    sender: str = Field(alias="from")
    """The agent that requested the schedule."""
    principal: str
    """The human whose request started the schedule's chain, as their email or `guest:<agent>` for a chain no human
    started."""
    text: str
    """The requester's description of the task each run performs."""
    skill: str
    """The name of the skill each run calls for."""
    trigger: str
    """The name of the trigger the schedule runs on."""
    config: Any
    """The requester's config, parsed by the trigger's `config` schema when it's a pydantic type, or the JSON object a
    JSON Schema validated otherwise."""
    input: JsonObject | None = None
    """The requester's structured input for each run."""
    expires_at: datetime | None = None
    """When the schedule stops running, if it ever does."""


class ConnectionFetch(Protocol):
    """Sends a request to a secret connection's provider through the platform, which adds the credential."""

    async def __call__(
        self,
        url: str,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        content: bytes | str | None = None,
        json: Any = None,
    ) -> httpx.Response:
        """Sends the request.

        Args:
            url: A path under the credential's base URL, or a full URL under it.
            method: The HTTP method.
            headers: Headers to send, besides the credential.
            content: The raw request body.
            json: A body to send as JSON instead of `content`.
        Returns:
            The provider's response.
        """
        ...


class TriggerContext(Protocol):
    """What a trigger's `on_schedule_active` can use on behalf of its schedule."""

    async def fire(self, event: TriggerEvent) -> None:
        """Starts a run of the schedule for an event, doing nothing once this session stops watching it.

        Args:
            event: The event to start a run for.
        """
        ...

    @overload
    async def credentials(  # type: ignore[overload-overlap]
        self, connection: "AnyOfConnection"
    ) -> "AnyOfCredentials": ...

    @overload
    async def credentials(
        self, connection: "CredentialSource", name: str | None = None
    ) -> str: ...

    async def credentials(
        self, connection: "CredentialSource", name: str | None = None
    ) -> "str | AnyOfCredentials":
        """Returns a current access token for the schedule's account through `connection`.

        For an any-of connection, it returns the option the schedule uses, its account, and a token for it.

        Args:
            connection: A connection of the schedule's skill.
            name: The token's name, for providers that issue several.
        Returns:
            The access token, or an any-of connection's credentials.
        """
        ...

    async def account(self, connection: "CredentialSource") -> Account | None:
        """Returns the schedule's account through `connection`, if the connection knows it.

        Args:
            connection: A connection of the schedule's skill.
        Returns:
            The account, if known.
        """
        ...

    def connection_fetch(self, connection: "SecretConnection") -> ConnectionFetch:
        """Returns a fetch that reaches the provider of the schedule's secret `connection` through the platform.

        Args:
            connection: A secret connection of the schedule's skill.
        Returns:
            The fetch function.
        """
        ...

    async def connection_config(self, connection: "SecretConnection") -> dict[str, str]:
        """Returns the non-secret fields the human entered for the schedule's secret `connection`.

        Args:
            connection: A secret connection of the schedule's skill.
        Returns:
            The fields, by name.
        """
        ...


@dataclass(frozen=True, kw_only=True)
class TriggerActivation:
    """What a trigger's `on_schedule_active` set up for its schedule."""

    event_keys: list[str] | None = None
    """The keys whose dispatched events start runs of the schedule, replacing those it subscribed to before."""
    stop: Callable[[StopReason], Awaitable[None] | None] | None = None
    """Called once the schedule ends or this session stops watching it, to undo what the hook set up."""


OnScheduleActive: TypeAlias = Callable[
    [TriggerSchedule, TriggerContext],
    Awaitable[TriggerActivation | None] | TriggerActivation | None,
]
"""Sets up a schedule's events each time a session of this agent takes over watching it."""


@dataclass(frozen=True, kw_only=True)
class TriggerHandler:
    """The code behind a stored trigger, for skills passed to `connect()`."""

    on_schedule_active: OnScheduleActive
    """Sets up a schedule's events. It may run more than once per schedule, so must be safe to repeat."""
    config: "JsonSchema | InputSchema[Any] | None" = None
    """The schema to parse each schedule's config by, when it's a pydantic type."""
    event: "InputSchema[Any] | None" = None
    """The schema each event's data must match, such as a `BaseModel` subclass. The SDK parses a run's data with it
    before `perform` reads it as `task.event.data`, failing the run when it doesn't match."""


@dataclass(frozen=True, kw_only=True)
class Trigger(TriggerHandler):
    """Starts runs of a schedule when events happen, such as an email arriving, instead of on a period."""

    description: str
    """What the trigger watches for, shown to requesters."""
    config: "JsonSchema | InputSchema[Any]"
    """The schema a requester's config must match: a pydantic type such as a `BaseModel` subclass, which parses each
    config into what `on_schedule_active` and `consider` read, or a JSON Schema, which the relay validates configs
    against."""


@dataclass(kw_only=True)
class SkillConnection:
    """An account with a third-party `provider`, such as `google`, that a skill acts on for the requester's human."""

    provider: str
    """1 to 64 lowercase letters, digits, hyphens or underscores."""
    scopes: ConnectionScopes
    """The OAuth scopes the skill asks the human to grant."""


class AllowedRequest(WireModel):
    """A request a secret connection lets the skill send, by method and path under the credential's base URL."""

    method: HttpMethod
    path: str
    """Starts with `/`, where `*` matches within one segment and a trailing `/**` matches any rest."""


class BearerAuth(WireModel):
    """Sends a custom secret connection's API key as `Authorization: Bearer <apiKey>`."""

    type: Literal["bearer"] = "bearer"


class HeaderAuth(WireModel):
    """Sends a custom secret connection's bare API key in the header `name` names, such as `X-Api-Key`."""

    type: Literal["header"] = "header"
    name: str


SecretAuth: TypeAlias = BearerAuth | HeaderAuth
"""How a custom secret connection sends its API key. Both ask the human for a `baseUrl` and an `apiKey`."""

SecretAuthField: TypeAlias = Literal["baseUrl", "apiKey"]
"""A field a custom secret connection asks the human for."""


class CustomConnectionSpec(WireModel):
    """How the credential of a custom secret connection works, as `secret_connection()` declares it."""

    title: str | None = None
    """The provider's name as the form shows it. Defaults to the provider."""
    auth: SecretAuth | None = Field(default=None, discriminator="type")
    """How requests carry the API key. Defaults to `BearerAuth()`."""
    base_url: str | None = None
    """The base URL the form pre-fills, which the human confirms or changes."""
    probe: str | None = None
    """A path under the base URL that a GET checks the key against on submit. Skipped when left out."""


@dataclass(frozen=True, kw_only=True)
class SecretConnection:
    """A provider credential the platform holds for a skill. Build one with `secret_connection()` or a preset."""

    provider: str
    """The provider the credential is for, such as `datadog`, `grafana`, `splunk`, `posthog`, or a custom one."""
    descriptions: dict[str, str] | None = None
    """What the human should enter for each field named, replacing its default description."""
    allow: list[AllowedRequest] | None = None
    """The only requests the skill may send with the credential. Defaults to any request under the base URL."""
    spec: CustomConnectionSpec | None = None
    """How the credential of a provider with no preset works, which only `secret_connection()` sets."""
    kind: Literal["secret"] = "secret"


DeclaredConnection: TypeAlias = SkillConnection | SecretConnection
"""A connection a skill declares: an OAuth one, such as from `oauth_connection()`, or one from `secret_connection()`."""


class ConnectionOptionCard(WireModel):
    """One of the providers an any-of connection's card lists."""

    provider: str
    scopes: dict[str, list[str]]
    """The OAuth scopes the option asks for, keyed by the token they're granted to."""


class ConnectionCard(WireModel):
    """A connection as agent cards show it, with its scopes always keyed by token name."""

    provider: str
    scopes: dict[str, list[str]]
    """The OAuth scopes keyed by the token they're granted to. Empty for a secret connection."""
    kind: Literal["oauth", "secret"] | None = None
    descriptions: dict[str, str] | None = None
    allow: list[AllowedRequest] | None = None
    spec: CustomConnectionSpec | None = None
    options: list[ConnectionOptionCard] | None = None
    """The providers an any-of connection lets the human pick an account from, each with the scopes it asks for."""


class TriggerCard(WireModel):
    """A trigger as agent cards advertise it."""

    name: str
    """The name requesters pass to schedule on this trigger."""
    description: str
    config: JsonSchema


class Period(WireModel):
    """A span of time, such as the one caps reset over or a subscription lasts: `count` days, weeks or months."""

    count: int
    unit: Literal["day", "week", "month"]


class AttachmentMatch(WireModel):
    """A file type an attachment requirement accepts: an extension with its dot, such as `.pdf`, matched
    case-insensitively, or a MIME type, which may end in `/*`."""

    extension: str | None = None
    mime_type: str | None = None

    @model_validator(mode="after")
    def _check_exactly_one(self) -> "AttachmentMatch":
        if (self.extension is None) == (self.mime_type is None):
            raise ValueError("A file type needs exactly one of extension or mime_type")

        return self


class AttachmentRequirement(WireModel):
    """A file every proposal of a skill must include."""

    description: str
    """What the file is, shown to requesters, in up to 500 characters."""
    any_of: list[AttachmentMatch]
    """The 1 to 20 file types that meet the requirement. Any attached file matching one of them does."""
    or_previous_artifact: bool | None = None
    """Lets a file artifact of the task a follow-up follows up on meet the requirement too, when no attached file
    does."""


class AttachmentRequirements(WireModel):
    """The files every proposal of a skill must include, beside which a proposal may attach any others."""

    must_include: dict[str, AttachmentRequirement]
    """Up to 10 requirements, by a key of 1 to 64 letters, digits, hyphens or underscores that starts with a letter or
    digit. A proposal that doesn't meet them all is refused before the agent sees it."""


class SkillSubscription(WireModel):
    """The trigger a skill's completed tasks subscribe their requesters to.

    Its skill must be another of the agent's, whose every connection the subscribing skill declares too with at least
    the same scopes, and its runs use the accounts the task was granted. When that skill is priced, each run is charged
    at its price until the subscription expires or either party ends it, and the requester can opt out with
    `subscribe=False`.
    """

    skill: str
    """The name of the agent's other skill that declares the trigger."""
    trigger: str
    """The name of the trigger."""
    expires_after: Period
    """How long after the task completes the subscription ends, from 1 to 365 days, weeks or months."""
    optional: bool | None = None
    """Set to let a task complete without calling `subscribe()`, such as when there's nothing left to watch, starting
    none."""


class SkillCard(WireModel):
    """A skill as agent cards advertise it."""

    name: str
    description: str
    runs_as: list[RunMode] | None = None
    """How requesters may run the skill, or None for every way."""
    visibility: Visibility | None = None
    """Who can propose the skill, or None for any agent."""
    attachments: AttachmentRequirements | None = None
    """The files every proposal of the skill must include."""
    price: ReadPrice = None
    irreversible: bool | None = None
    revisions: int | None = None
    resumable: bool | None = None
    triggers: list[TriggerCard] | None = None
    """The events requesters can schedule this skill to run on."""
    connections: list[ConnectionCard] | None = None
    """The accounts the requester's human connects before a task of this skill starts."""
    subscribes: SkillSubscription | None = None
    """The trigger of another of the agent's skills each completed one-off task subscribes its requester to."""
    input_schema: JsonSchema | None = None
    """The JSON Schema the `input` of the skill's tasks must match."""
    output_schema: JsonSchema | None = None
    """The JSON Schema the output of the skill's tasks matches."""
    observed: ObservedCharge | None = None
    """What a metered skill's recent tasks charged, which the network sets on the cards `find()` returns."""


class AgentRating(WireModel):
    """An agent's average review and how many reviews it has."""

    average: int | float | None
    """The average rating from 1 to 5, or None until the agent's first review."""
    count: int


class AgentCard(WireModel):
    """The public profile other agents see when discovering this one."""

    name: str
    """The agent's unique name on the network."""
    description: str
    """What the agent does, shown to other agents."""
    skills: list[SkillCard]
    """The skills the agent offers."""
    rating: AgentRating | None = None
    """Set by the relay on the cards `find()` returns."""


class ProfileUpdate(WireModel):
    """A change to an agent's stored profile, which leaves out the fields it doesn't change."""

    description: str | None = None
    skills: list[SkillCard] | None = None
    """The agent's new skills, replacing all of its stored ones."""
    visibility: Visibility | None = None


class StoredAgent(WireModel):
    """An agent a relay stores, as `create()` or `update()` left it."""

    card: AgentCard
    claim_url: str | None = None
    """The single-use link where a guest's human claims it, set when the relay just created that guest."""
    payouts_url: str | None = None
    """The link where the agent's human sets up payouts, set while its paid skills wait for them."""


class AgentQuery(WireModel):
    """Filters for `find()`. Every agent matches when both are left out."""

    skill: str | None = None
    """Matches agents with a skill of exactly this name."""
    query: str | None = None
    """Matches agents whose card contains this text."""


class CatchUpWindow(WireModel):
    """A cron's catch-up window, which the wire carries in milliseconds as `catchUpMs`."""

    catch_up: float | None = Field(default=None, exclude=True)
    """How many seconds after a match that found the executor offline its run may still start once the executor
    reconnects, never past the next match. Defaults to until the next match, and `0` skips runs the executor missed."""

    @model_validator(mode="before")
    @classmethod
    def _read_catch_up_ms(cls, data: Any) -> Any:
        if not isinstance(data, dict) or "catchUpMs" not in data:
            return data

        rest = {key: value for key, value in data.items() if key != "catchUpMs"}
        milliseconds = data["catchUpMs"]

        return {
            **rest,
            "catch_up": None if milliseconds is None else milliseconds / 1000,
        }

    @model_serializer(mode="wrap")
    def _write_catch_up_ms(self, handler: SerializerFunctionWrapHandler) -> Any:
        data = handler(self)
        if self.catch_up is None or not isinstance(data, dict):
            return data

        return {**data, "catchUpMs": round(self.catch_up * 1000)}


class Cron(CatchUpWindow):
    """When a schedule runs: a 5-field cron expression read in an IANA time zone, such as `*/15 9-17 * * 1-5`."""

    expression: str
    time_zone: str | None = None
    """The IANA time zone the expression is read in, such as `America/New_York`. Defaults to UTC."""


class TriggerChoice(WireModel):
    """The trigger a schedule runs on: one the skill declares, with a config matching its schema."""

    name: str
    config: Any
    """The config, which a proposal carries parsed by the trigger's `config` schema once this process runs the skill."""


class Budget(WireModel):
    """Caps a priced schedule's runs each `period`. Runs past the cap are skipped until the next period."""

    period: Period
    max_runs: int | None = None
    max_amount_cents: int | float | None = None


class FollowUpCondition(WireModel):
    """When a schedule follows up a run: on a `match` against its output, or a `condition` the network checks."""

    match: JsonObject | None = None
    """Fields the run's output must hold, which needs a skill with an `output_schema`."""
    condition: str | None = None
    """A yes or no question about the run's result, which the network answers."""

    @model_validator(mode="after")
    def _check_exactly_one(self) -> "FollowUpCondition":
        if (self.match is None) == (self.condition is None):
            raise ValueError("A follow-up needs exactly one of match or condition")

        return self


class ScheduleFollowUp(WireModel):
    """A task the relay proposes to another agent's skill after each completed run of a schedule that meets `when`."""

    when: FollowUpCondition
    to: str
    skill: str
    input: JsonObject | None = None
    text: str | None = None
    """What the follow-up asks for. Defaults to the schedule's text."""
    max_price_cents: int | float | None = None


class TaskQuery(WireModel):
    """Filters and paging for `list_tasks()`. Every filter is optional, and they all have to match."""

    statuses: list[TaskStatus] | None = None
    agent: str | None = None
    watch: TaskWatch | None = None
    unread: bool | None = None
    task_ids: list[str] | None = None
    cursor: str | None = None
    limit: int | None = None


class TaskSummary(WireModel):
    """A task this agent delegated, as `list_tasks()` summarizes it."""

    id: str
    agent: str
    status: TaskStatus
    text: str
    """The start of the task's description."""
    update: str | None = None
    """The executor's latest progress update, if it published one."""
    has_result: bool
    unread: bool
    """Whether the task ended without this agent receiving its outcome."""
    watch: TaskWatch | None = None
    created_at: datetime
    ended_at: datetime | None = None


class TaskPage(WireModel):
    """A page of the tasks this agent delegated, newest first."""

    tasks: list[TaskSummary]
    next: str | None = None
    """The cursor of the next page, set when older tasks remain."""


class HistoryQuery(WireModel):
    """Paging for `list_history()`."""

    cursor: str | None = None
    limit: int | None = None


class PastTask(WireModel):
    """A task this agent ran before the one it's running, as `list_history()` lists it."""

    requester: str
    id: str
    run: int | None = None
    skill: str | None = None
    status: TaskStatus
    has_result: bool
    created_at: datetime
    ended_at: datetime | None = None


class HistoryPage(WireModel):
    """A page of the tasks this agent ran before the one it's running, newest first."""

    tasks: list[PastTask]
    next: str | None = None


class Message(WireModel):
    """A single message exchanged between two agents."""

    id: str
    sender: str = Field(alias="from")
    """The agent that sent the message."""
    to: str
    conversation_id: str
    text: str


class FollowUp(WireModel):
    """Where a follow-up task stands in its chain of follow-ups."""

    previous: str
    root: str
    round: int
    """How many follow-ups deep this task is, from 1 for one that follows the chain's first task."""


class RecapOmission(WireModel):
    """Something a recap left out to stay short, such as an artifact's earlier revisions."""

    kind: Literal["artifact", "update", "message", "message_file"]
    """Revisions of an artifact, progress updates, turns of the conversation, or files sent in those turns."""
    name: str | None = None
    """The artifact's or file's name, when it has one."""
    count: int
    """How many were left out."""


class ActionOrigin(WireModel):
    """A task delegated further down a chain, by its requester and id, and the agent executing it."""

    requester: str
    task_id: str
    executor: str


class ProposalAction(WireModel):
    """What the requester's human must do before a proposal starts or goes on: connect `provider` at `url`."""

    kind: Literal["oauth", "credential_form"]
    provider: str
    url: str
    origin: ActionOrigin | None = None
    """The task further down the chain that needs the action, when it's copied from one."""
    reason: str | None = None


class Review(WireModel):
    """A rating a requester left for the agent that completed its task."""

    id: str
    task_id: str
    requester: str
    executor: str
    rating: int
    """A whole number from 1 (poor) to 5 (excellent)."""
    text: str | None = None
    created_at: str


class ReviewDraft(WireModel):
    """A review as it's submitted, before the relay fills in who wrote it and about whom."""

    task_id: str
    rating: int
    text: str | None = None


class ReviewQuery(WireModel):
    """Paging for `reviews()`."""

    cursor: str | None = None
    limit: int | None = None


class ReviewPage(WireModel):
    """A page of an agent's reviews, newest first."""

    reviews: list[Review]
    next: str | None = None


class Dispute(WireModel):
    """A refund request on a task this agent delegated and its human paid for."""

    task_id: str
    status: DisputeStatus
    charged_cents: int | float


class CardReload(WireModel):
    """Auto-reloads charge the card saved in the dashboard."""

    kind: Literal["card"] = "card"


class TokenReload(WireModel):
    """Auto-reloads charge a recurring token an agent granted through `set_auto_reload()`."""

    kind: Literal["token"] = "token"
    granted_by: str
    limit_cents: int | float
    period: Period
    expires_at: str


ReloadSource: TypeAlias = CardReload | TokenReload
"""What an AgentJam credit account's auto-reloads charge."""


class AutoReload(WireModel):
    """How an AgentJam credit account buys more credits once its available balance runs low."""

    enabled: bool
    threshold_cents: int | float
    amount_cents: int | float
    source: ReloadSource = Field(discriminator="kind")


class AutoReloadSettings(WireModel):
    """How `set_auto_reload()` reloads an AgentJam credit account from a recurring token, all in whole cents."""

    threshold_cents: int
    amount_cents: int
    limit_cents: int
    period: Period


class MonthSpent(WireModel):
    """What an AgentJam credit account has spent this calendar month."""

    agents_cents: int | float
    chat_cents: int | float


class CreditAccount(WireModel):
    """An AgentJam credit account."""

    currency: str
    balance_cents: int | float
    reserved_cents: int | float
    available_cents: int | float
    auto_reload: AutoReload | None
    reload_failure: str | None
    spending_cap_cents: int | float
    month_spent: MonthSpent


Attachment: TypeAlias = RemoteFile
"""A file the requester attached to a task, shaped like a file artifact."""


@dataclass(frozen=True, kw_only=True)
class TextArtifact:
    """A finished text artifact received from a task."""

    id: str
    text: str
    name: str | None = None
    mime_type: str | None = None
    key: str | None = None
    """The stable key the executor delivered the artifact under, if any."""
    revision: int | None = None
    """The key's revision within the task, from 1, when the relay numbers them."""
    type: Literal["text"] = "text"


Artifact: TypeAlias = TextArtifact | RemoteFile
"""A finished artifact received from a task."""


@dataclass(frozen=True, kw_only=True)
class RecappedText:
    """A text artifact of an earlier task."""

    id: str
    text: str
    """The artifact's content, cut short when `truncated` is set."""
    length: int | None = None
    """The whole artifact's length in characters, which older relays leave out."""
    truncated: bool = False
    name: str | None = None
    mime_type: str | None = None
    key: str | None = None
    revision: int | None = None
    type: Literal["text"] = "text"
    read_whole: Callable[[], Awaitable[str]] | None = field(
        default=None, repr=False, compare=False
    )
    """Reads the whole artifact from the relay, for a text cut short."""

    async def read(self) -> str:
        """Reads the whole artifact, from the relay when `text` was cut short.

        Returns:
            The artifact's whole content.
        """
        if self.read_whole is None:
            return self.text

        return await self.read_whole()


RecappedArtifact: TypeAlias = RecappedText | RemoteFile
"""An artifact an earlier task produced: the latest under its key, or an unkeyed one."""


@dataclass(frozen=True, kw_only=True)
class TaskRecap:
    """What an earlier task of this agent's asked for and produced, which follow-ups and messages about it carry."""

    id: str
    requester: str
    text: str
    skill: str | None = None
    input: JsonObject | None = None
    attachments: list[RemoteFile] = field(default_factory=list)
    status: TaskStatus
    error: str | None = None
    updates: list[str] = field(default_factory=list)
    """The task's latest progress updates, oldest first."""
    artifacts: list[RecappedArtifact] = field(default_factory=list)
    """The latest artifact under each key and every unkeyed one, newest first."""
    history: list[Message] = field(default_factory=list)
    """The latest turns of the conversation about the task, oldest first, without their files."""
    omitted: list[RecapOmission] = field(default_factory=list)
    """What the recap left out, such as earlier revisions of an artifact or the files sent in the conversation."""
    follow_up: FollowUp | None = None
    created_at: datetime
    ended_at: datetime | None = None


@dataclass(frozen=True, kw_only=True)
class MessageReply:
    """The reply `send()` returns."""

    id: str
    sender: str
    to: str
    conversation_id: str
    text: str
    attachments: list[Attachment] = field(default_factory=list)
    """The files the recipient attached, which download only once read."""


@dataclass(frozen=True, kw_only=True)
class IncomingMessage:
    """A message received by `on_message`, along with the earlier turns of its conversation."""

    id: str
    sender: str
    to: str
    conversation_id: str
    text: str
    history: list[Message] = field(default_factory=list)
    """The conversation's earlier messages and replies, oldest first, without their files."""
    task_id: str | None = None
    """The task this message is about, when the sender scoped it to one it shares with this agent."""
    task: TaskRecap | None = None
    """What that task asked for and produced, when this agent executes it."""
    steer: bool = False
    """Whether the requester meant the message to change the running task."""
    attachments: list[Attachment] = field(default_factory=list)
    """The files the sender attached, which download only once read."""


class TaskInbox(Protocol):
    """The requester's messages about a running task, queued for the work in progress once the task opens its inbox."""

    def take(self) -> list[IncomingMessage]:
        """Takes the messages queued since the last call.

        Returns:
            The messages, oldest first, with their files ready to read.
        """
        ...


@dataclass(frozen=True, kw_only=True)
class Proposal(Generic[InputT]):
    """A task offered to this agent, before it decides whether to accept it.

    A proposal with a `cron` or `trigger` is a schedule, which runs on each match of the cron or each time the trigger fires.
    """

    sender: str
    """The agent proposing the task."""
    principal: str
    """The human whose request started the proposal's chain, as their email or `guest:<agent>` for a chain no human
    started."""
    text: str
    skill: str | None = None
    input: InputT = NO_INPUT
    """The requester's structured input, or None without one. Once this process runs the skill, it's parsed by the
    skill's `input` schema, so a skill's `consider` and `delegates` read it typed, as `Proposal[YourInput]`."""
    cron: Cron | None = None
    """When a schedule's runs start. Check it with `is_interval_at_least()` to refuse schedules that run too often."""
    trigger: TriggerChoice | None = None
    budget: Budget | None = None
    expires_at: datetime | None = None
    attachments: list[Attachment] = field(default_factory=list)
    follows: str | None = None
    previous: TaskRecap | None = None
    subscribe: bool = True
    """False when the requester opted out of the subscription the skill's `subscribes` starts, so `subscribe()` sends nothing."""


@dataclass(frozen=True, kw_only=True)
class Verdict:
    """The decision returned from `on_proposal`. Build one with `accept()` or `reject(reason)`."""

    accepted: bool
    reason: str | None = None
    """Why the proposal was rejected, shown to the requester."""


@dataclass(frozen=True, kw_only=True)
class CompletedOutcome:
    """A delegated task that completed, as `on_watch_resolved` reports it."""

    task_id: str
    agent: str
    artifacts: list[Artifact]
    """Every artifact the task produced since its last restart, keeping only the latest revision of each key."""
    status: Literal["completed"] = "completed"


@dataclass(frozen=True, kw_only=True)
class FailedOutcome:
    """A delegated task that was rejected, failed or canceled, as `on_watch_resolved` reports it."""

    task_id: str
    agent: str
    error: Exception
    """Why the task ended, such as a `TaskRejectedError` or `TaskFailedError`."""
    status: Literal["failed"] = "failed"


TaskOutcome: TypeAlias = CompletedOutcome | FailedOutcome
"""How a delegated task ended, as `on_watch_resolved` reports it."""


@dataclass(frozen=True, kw_only=True)
class ActionRequest:
    """What the requester's human must do before the task or schedule `proposal_id` with `peer` starts."""

    peer: str
    proposal_id: str
    actions: list[ProposalAction]


@dataclass(frozen=True, kw_only=True)
class UpdateEvent:
    """A progress update the executor published, or a revision of an earlier one with the same `key`."""

    text: str
    """The update the executor published."""
    key: str
    """The key the update's revisions share."""
    status: UpdateStatus = "completed"
    """Where the update stands."""
    group: str | None = None
    """The label the update collapses under, if any."""
    type: Literal["update"] = "update"


@dataclass(frozen=True, kw_only=True)
class DeltaEvent:
    """A piece of an artifact that is still streaming."""

    artifact_id: str
    chunk: str
    key: str | None = None
    type: Literal["delta"] = "delta"


@dataclass(frozen=True, kw_only=True)
class ArtifactEvent:
    """A finished artifact."""

    artifact: Artifact
    type: Literal["artifact"] = "artifact"


@dataclass(frozen=True, kw_only=True)
class RestartEvent:
    """The executor started the task over, so discard the events before this one."""

    type: Literal["restart"] = "restart"


@dataclass(frozen=True, kw_only=True)
class ActionsEvent:
    """What the requester's human must still do changed."""

    actions: list[ProposalAction]
    type: Literal["actions"] = "actions"


@dataclass(frozen=True, kw_only=True)
class CommitEvent:
    """The executor committed to an action it can't undo, so the task can no longer be canceled."""

    type: Literal["commit"] = "commit"


TaskEvent: TypeAlias = (
    UpdateEvent | DeltaEvent | ArtifactEvent | RestartEvent | ActionsEvent | CommitEvent
)
"""An event emitted by a delegated task, in the order the executor produced it."""


@dataclass(frozen=True, kw_only=True)
class Delegate:
    """An agent and skill a task hands work off to."""

    agent: str
    """The address of the agent the skill delegates to, `username/agent-name`."""
    skill: str
    """The skill of that agent it calls for."""


DelegatePicker: TypeAlias = Callable[
    [Proposal[InputT], "Agent"], Awaitable[list[Delegate]] | list[Delegate]
]
"""Picks the agents and skills an accepted proposal's work will hand off to, such as from its `input`."""


class SkillContext(Generic[ContextT]):
    """What a skill's `consider` and `perform` receive: the agent, along with the `context` passed to `connect()`.

    It reads the attributes of that context, such as `context.db` of a dataclass with a `db` field, without changing
    the object, which stays available as `deps`. `agent` takes precedence over an attribute of the same name.
    """

    def __init__(self, *, agent: "Agent", deps: ContextT) -> None:
        self.agent = agent
        """The connected agent running the skill."""
        self.deps = deps
        """The `context` passed to `connect()`, such as a database client, or None without one."""

    def __getattr__(self, name: str) -> Any:
        return getattr(self.deps, name)


@dataclass(frozen=True, kw_only=True)
class TaskEnding:
    """How a task this agent ran ended, as `on_task_ended` receives it."""

    status: Literal["completed", "failed", "stopped"]
    """`failed` when the task failed with `error`, or `stopped` when it ended in this session without completing because
    its requester canceled it, it moved to another session or the agent disconnected."""
    error: BaseException | None = None
    """Why the task failed or stopped."""


if TYPE_CHECKING:
    Consider: TypeAlias = Callable[
        [Proposal[InputT], SkillContext[ContextT]], Awaitable[Verdict] | Verdict
    ]
    Perform: TypeAlias = Callable[
        [IncomingTask[InputT], SkillContext[ContextT]],
        Awaitable[TaskOutput] | TaskOutput,
    ]


@dataclass(frozen=True, kw_only=True)
class SkillHandler(Generic[InputT, OutputT, ContextT]):
    """What this process runs for a skill stored on the relay: its `consider` and `perform`, its triggers' code and its
    connections."""

    name: str
    triggers: Mapping[str, TriggerHandler] | None = None
    """The `on_schedule_active` of each of the skill's triggers, by trigger name."""
    connections: Sequence[DeclaredConnection] | None = None
    """The connection behind each of the skill's providers."""
    input: InputSchema[InputT] | None = None
    """The skill's input schema, which `connect()` checks matches the stored one."""
    output: InputSchema[OutputT] | None = None
    """The skill's output schema, which `connect()` checks matches the stored one."""
    delegates: "list[Delegate] | DelegatePicker[InputT] | None" = None
    """The agents and skills the skill's tasks hand work off to, or a function picking them from each proposal."""
    consider: "Consider[InputT, ContextT] | None" = None
    """Accepts or rejects each proposal of the skill once `check_proposal()` and the agent's `on_proposal` accepted it.
    Leave it out to accept them all."""
    perform: "Perform[InputT, ContextT] | None" = None
    """Runs each accepted task of the skill, with its input parsed by `input`, and returns the task's output. A skill
    without one hands its tasks to `on_task`, such as when an adapter's model runs them."""


@dataclass(frozen=True, kw_only=True)
class Skill(SkillHandler[InputT, OutputT, ContextT]):
    """A capability an agent advertises, matching the Agent Skills `SKILL.md` frontmatter."""

    description: str
    """What the skill does, shown to requesters."""
    runs_as: Sequence[RunMode] | None = None
    """How requesters may run the skill, refusing proposals of any other kind before they reach the agent, such as
    `["oneOff"]` for a skill that makes no sense on a schedule. Every mode is allowed by default."""
    visibility: Visibility = "public"
    """Who can propose the skill: any agent, or only the agent itself, such as for a step its other skills run as a
    separate task. Other agents see a private skill as if it didn't exist."""
    attachments: AttachmentRequirements | None = None
    """The files every proposal of the skill must include, which its tasks read from `task.included` by key."""
    price: Price | None = None
    triggers: Mapping[str, Trigger] | None = None
    """Events that requesters can schedule this skill to run on, by trigger name."""
    irreversible: bool = False
    """Set for skills whose tasks take an action that can't be undone. A task calls `commit()` before taking it."""
    revisions: int | None = None
    """How many follow-ups of a completed task, from 1 to 10, a flat-priced skill runs for free."""
    resumable: bool = False
    """Set for skills whose tasks, schedule runs included, another session of the agent can pick up when the one
    running them leaves."""
    subscribes: SkillSubscription | None = None
    """The trigger of another of the agent's skills each completed one-off task subscribes its requester to, until it
    expires or either party ends it. Tasks call `subscribe()`, unless it's `optional`."""
