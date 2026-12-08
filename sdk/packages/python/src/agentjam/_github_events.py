import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypeAlias, TypeGuard, assert_never

import httpx
from pydantic import ValidationError

from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._events import (
    MAX_EVENT_KEY_LENGTH,
    MAX_EVENT_KEYS,
    ReportedEvent,
    SourceEvent,
    fit_largest_fields,
)
from agentjam._github_api import (
    GITHUB_API,
    REPOSITORY_PROPERTY,
    construct_github_error,
    fetch_github,
    get_repository,
)
from agentjam._models import WireModel
from agentjam._polling import truncate_summary
from agentjam._providers import encode_component
from agentjam._types import (
    JsonObject,
    JsonSchema,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)

GitHubEventScope: TypeAlias = Literal["repository", "account", "global"]

GitHubEventName: TypeAlias = Literal[
    "commit_comment",
    "create",
    "delete",
    "fork",
    "gollum",
    "installation_target",
    "issue_comment",
    "issue_dependencies",
    "issue_relates_to",
    "issues",
    "label",
    "merge_group",
    "meta",
    "milestone",
    "public",
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "pull_request_review_thread",
    "push",
    "release",
    "repository",
    "repository_dispatch",
    "security_advisory",
    "star",
    "sub_issues",
    "watch",
    "workflow_dispatch",
    "workflow_job",
    "workflow_run",
]
"""The name of a GitHub webhook event that `github_triggers()` has a trigger for, such as `issue_comment`."""


@dataclass(frozen=True, kw_only=True)
class Refetch:
    path: Callable[[JsonObject], str | None]
    """Where GitHub answers with the field, given the payload it was left out of."""
    pick: str
    """The field of GitHub's answer that holds it."""


@dataclass(frozen=True, kw_only=True)
class GitHubEventSpec:
    description: str
    scope: GitHubEventScope = "repository"
    """What the event's keys are scoped to."""
    actions: tuple[str, ...] | Literal["custom"] | None = None
    """The event's actions, or `custom` when the sender names them. None for events without actions."""
    refetch: Mapping[str, Refetch] = field(default_factory=dict)
    """The fields of an oversized payload that GitHub answers with somewhere other than their own `url`."""


# Invariant: `id` is set unless `kind` is global.
@dataclass(frozen=True, kw_only=True)
class EventScope:
    kind: GitHubEventScope
    id: int | None = None


class GitHubEventData(WireModel):
    """A GitHub webhook event, as the `task.event.data` of a run of one of the event triggers `github_triggers()` returns."""

    event: GitHubEventName
    """The webhook event's name, such as `issue_comment`."""
    action: str | None
    """What happened, such as `created`, for events that have actions."""
    delivery_id: str
    """The delivery's `X-GitHub-Delivery` id, which GitHub keeps when it redelivers."""
    repository: str | None
    """The repository the event happened in, as `owner/name`."""
    repository_id: int | None
    sender: str | None
    """The login of the user whose action caused the event."""
    payload: JsonObject
    """GitHub's webhook payload, without the fields `omitted` names."""
    omitted: dict[str, str | None] | None = None
    """The fields left out of a payload over 64 KB, each with the API URL it's fetched again from, or None if GitHub has none."""


class EventTask(Protocol):
    """A run whose event `read_github_event()` reads, such as the `IncomingTask` that `on_task` receives."""

    @property
    def event(self) -> TriggerEvent | None: ...

    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str: ...


def read_object(value: object) -> JsonObject | None:
    return value if isinstance(value, dict) else None


def read_text(source: JsonObject | None, key: str) -> str | None:
    value = (source or {}).get(key)

    return value if isinstance(value, str) else None


def read_number(source: JsonObject | None, key: str) -> int | None:
    value = (source or {}).get(key)

    return value if isinstance(value, int) and not isinstance(value, bool) else None


def construct_compare_path(payload: JsonObject) -> str | None:
    repository = read_text(read_object(payload.get("repository")), "full_name")
    before, after = read_text(payload, "before"), read_text(payload, "after")
    if not repository or not before or not after:
        return None

    return f"/repos/{repository}/compare/{before}...{after}"


GITHUB_EVENTS: dict[GitHubEventName, GitHubEventSpec] = {
    "commit_comment": GitHubEventSpec(
        description="A commit or diff is commented on in a GitHub repository",
        actions=("created",),
    ),
    "create": GitHubEventSpec(
        description="A branch or tag is created in a GitHub repository"
    ),
    "delete": GitHubEventSpec(
        description="A branch or tag is deleted in a GitHub repository"
    ),
    "fork": GitHubEventSpec(description="A GitHub repository is forked"),
    "gollum": GitHubEventSpec(
        description="A wiki page of a GitHub repository is created or updated"
    ),
    "installation_target": GitHubEventSpec(
        description="The account a GitHub App is installed on is renamed",
        scope="account",
        actions=("renamed",),
    ),
    "issue_comment": GitHubEventSpec(
        description="A comment on an issue or pull request in a GitHub repository is created, edited, deleted, pinned, or unpinned",
        actions=("created", "deleted", "edited", "pinned", "unpinned"),
    ),
    "issue_dependencies": GitHubEventSpec(
        description="An issue's dependency, such as blocked by or blocking, is added or removed in a GitHub repository",
        actions=(
            "blocked_by_added",
            "blocked_by_removed",
            "blocking_added",
            "blocking_removed",
        ),
    ),
    "issue_relates_to": GitHubEventSpec(
        description="A related issue is added to or removed from an issue in a GitHub repository",
        actions=("relates_to_added", "relates_to_removed"),
    ),
    "issues": GitHubEventSpec(
        description="An issue in a GitHub repository is opened, edited, closed, assigned, labeled, or otherwise changed",
        actions=(
            "assigned",
            "closed",
            "deleted",
            "demilestoned",
            "edited",
            "field_added",
            "field_removed",
            "labeled",
            "locked",
            "milestoned",
            "opened",
            "pinned",
            "reopened",
            "status_changed",
            "transferred",
            "typed",
            "unassigned",
            "unlabeled",
            "unlocked",
            "unpinned",
            "untyped",
        ),
    ),
    "label": GitHubEventSpec(
        description="A label of a GitHub repository is created, edited, deleted, archived, or unarchived",
        actions=("archived", "created", "deleted", "edited", "unarchived"),
    ),
    "merge_group": GitHubEventSpec(
        description="A pull request joins a GitHub repository's merge queue, which requests its checks, or its merge group is destroyed",
        actions=("checks_requested", "destroyed"),
    ),
    "meta": GitHubEventSpec(
        description="The webhook of the agent's GitHub App or repository is deleted",
        scope="global",
        actions=("deleted",),
    ),
    "milestone": GitHubEventSpec(
        description="A milestone of a GitHub repository is created, opened, closed, edited, or deleted",
        actions=("closed", "created", "deleted", "edited", "opened"),
    ),
    "public": GitHubEventSpec(
        description="A GitHub repository changes from private to public"
    ),
    "pull_request": GitHubEventSpec(
        description="A pull request in a GitHub repository is opened, edited, closed, synchronized, labeled, or otherwise changed",
        actions=(
            "assigned",
            "auto_merge_disabled",
            "auto_merge_enabled",
            "closed",
            "converted_to_draft",
            "demilestoned",
            "dequeued",
            "edited",
            "enqueued",
            "labeled",
            "locked",
            "milestoned",
            "opened",
            "ready_for_review",
            "reopened",
            "review_request_removed",
            "review_requested",
            "stacked",
            "synchronize",
            "unassigned",
            "unlabeled",
            "unlocked",
        ),
    ),
    "pull_request_review": GitHubEventSpec(
        description="A pull request review is submitted, edited, or dismissed in a GitHub repository",
        actions=("dismissed", "edited", "submitted"),
    ),
    "pull_request_review_comment": GitHubEventSpec(
        description="A comment on a pull request's diff is created, edited, or deleted in a GitHub repository",
        actions=("created", "deleted", "edited"),
    ),
    "pull_request_review_thread": GitHubEventSpec(
        description="A pull request review thread is resolved or unresolved in a GitHub repository",
        actions=("resolved", "unresolved"),
    ),
    "push": GitHubEventSpec(
        description="Commits or tags are pushed to a GitHub repository",
        refetch={"commits": Refetch(path=construct_compare_path, pick="commits")},
    ),
    "release": GitHubEventSpec(
        description="A release of a GitHub repository is created, edited, published, unpublished, or deleted",
        actions=(
            "created",
            "deleted",
            "edited",
            "prereleased",
            "published",
            "released",
            "unpublished",
        ),
    ),
    "repository": GitHubEventSpec(
        description="A GitHub repository is created, deleted, archived, unarchived, publicized, privatized, edited, renamed, or transferred",
        actions=(
            "archived",
            "created",
            "deleted",
            "edited",
            "privatized",
            "publicized",
            "renamed",
            "transferred",
            "unarchived",
        ),
    ),
    "repository_dispatch": GitHubEventSpec(
        description="A repository dispatch is sent to a GitHub repository",
        actions="custom",
    ),
    "security_advisory": GitHubEventSpec(
        description="A GitHub-reviewed global security advisory is published, updated, or withdrawn",
        scope="global",
        actions=("published", "updated", "withdrawn"),
    ),
    "star": GitHubEventSpec(
        description="A GitHub repository is starred or unstarred",
        actions=("created", "deleted"),
    ),
    "sub_issues": GitHubEventSpec(
        description="A sub-issue or parent issue is added or removed in a GitHub repository",
        actions=(
            "parent_issue_added",
            "parent_issue_removed",
            "sub_issue_added",
            "sub_issue_removed",
        ),
    ),
    "watch": GitHubEventSpec(
        description="Someone stars a GitHub repository", actions=("started",)
    ),
    "workflow_dispatch": GitHubEventSpec(
        description="A GitHub Actions workflow is run manually in a GitHub repository"
    ),
    "workflow_job": GitHubEventSpec(
        description="A GitHub Actions workflow job is queued, waiting, in progress, or completed in a GitHub repository",
        actions=("completed", "in_progress", "queued", "waiting"),
    ),
    "workflow_run": GitHubEventSpec(
        description="A GitHub Actions workflow run is requested, in progress, or completed in a GitHub repository",
        actions=("completed", "in_progress", "requested"),
    ),
}

ACCOUNT_PROPERTY: JsonSchema = {
    "type": "string",
    "pattern": r"^[A-Za-z0-9-]{1,39}$",
    "description": "The login of the GitHub user or organization the app is installed on",
}

SCOPE_PROPERTIES: dict[GitHubEventScope, dict[str, JsonSchema]] = {
    "repository": {"repository": REPOSITORY_PROPERTY},
    "account": {"account": ACCOUNT_PROPERTY},
    "global": {},
}

GONE_STATUSES = {404, 410}


def is_github_event_name(name: str) -> TypeGuard[GitHubEventName]:
    return name in GITHUB_EVENTS


def is_github_api_url(url: str) -> bool:
    try:
        parsed = httpx.URL(url)
    except httpx.InvalidURL:
        return False

    return (parsed.scheme, parsed.host, parsed.port) == (
        "https",
        "api.github.com",
        None,
    )


def construct_scope_prefix(scope: EventScope) -> str:
    match scope.kind:
        case "repository":
            return f"github:{scope.id}"

        case "account":
            return f"github:account:{scope.id}"

        case "global":
            return "github"

        case _:
            assert_never(scope.kind)


def construct_event_key(
    name: GitHubEventName, scope: EventScope, action: str | None = None
) -> str:
    suffix = "" if action is None else f".{action}"

    return f"{construct_scope_prefix(scope)}:{name}{suffix}"


def construct_actions_property(
    actions: tuple[str, ...] | Literal["custom"],
) -> JsonSchema:
    is_custom = actions == "custom"

    return {
        "type": "array",
        "items": (
            {"type": "string", "minLength": 1, "maxLength": 100}
            if is_custom
            else {"type": "string", "enum": list(actions)}
        ),
        "minItems": 1,
        "maxItems": MAX_EVENT_KEYS,
        "uniqueItems": True,
        "description": (
            "The event types of the dispatches to run on. Leave it out to run on every dispatch"
            if is_custom
            else "The actions to run on. Leave it out to run on every action"
        ),
    }


def construct_event_config(spec: GitHubEventSpec) -> JsonSchema:
    properties = SCOPE_PROPERTIES[spec.scope]
    actions = (
        {}
        if spec.actions is None
        else {"actions": construct_actions_property(spec.actions)}
    )

    return {
        "type": "object",
        "properties": {**properties, **actions},
        **({"required": list(properties)} if properties else {}),
    }


async def get_account_id(token: str, account: str) -> int:
    path = f"/users/{encode_component(account)}"
    response = await fetch_github(token, path)
    if response.status_code in GONE_STATUSES:
        raise AgentJamError(
            f"GitHub has no account named {account}, so it can't be watched"
        )

    if not response.is_success:
        raise construct_github_error(response, path)

    return int(response.json()["id"])


async def resolve_schedule_scope(
    scope: GitHubEventScope,
    schedule: TriggerSchedule,
    read_token: Callable[[], Awaitable[str]],
) -> EventScope:
    match scope:
        case "repository":
            repository = await get_repository(
                await read_token(), schedule.config["repository"]
            )

            return EventScope(kind="repository", id=repository.id)

        case "account":
            id = await get_account_id(await read_token(), schedule.config["account"])

            return EventScope(kind="account", id=id)

        case "global":
            return EventScope(kind="global")

        case _:
            assert_never(scope)


def construct_event_trigger(
    name: GitHubEventName, connection: CredentialSource
) -> Trigger:
    spec = GITHUB_EVENTS[name]

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        scope = await resolve_schedule_scope(
            spec.scope, schedule, lambda: context.credentials(connection)
        )
        actions: list[str] | None = schedule.config.get("actions")
        event_keys = (
            [construct_event_key(name, scope)]
            if actions is None
            else [construct_event_key(name, scope, action) for action in actions]
        )

        return TriggerActivation(event_keys=event_keys)

    return Trigger(
        description=spec.description,
        config=construct_event_config(spec),
        on_schedule_active=activate,
    )


def construct_event_triggers(connection: CredentialSource) -> dict[str, Trigger]:
    """One trigger per GitHub webhook event, named after it."""
    return {name: construct_event_trigger(name, connection) for name in GITHUB_EVENTS}


def read_delivery_scope(
    scope: GitHubEventScope, payload: JsonObject
) -> EventScope | None:
    if scope == "global":
        return EventScope(kind="global")

    id = read_number(read_object(payload.get(scope)), "id")

    return None if id is None else EventScope(kind=scope, id=id)


def read_subject(payload: JsonObject) -> str | None:
    for key in ("pull_request", "issue"):
        if (item := read_object(payload.get(key))) is not None:
            return f"#{item.get('number')} {item.get('title')}"

    texts = (
        read_text(read_object(payload.get("release")), "tag_name"),
        read_text(read_object(payload.get("workflow_run")), "name"),
        read_text(read_object(payload.get("workflow_job")), "name"),
        read_text(read_object(payload.get("security_advisory")), "summary"),
        read_text(payload, "ref"),
    )

    return next((text for text in texts if text is not None), None)


def summarize_event(data: GitHubEventData) -> str:
    subject = read_subject(data.payload)
    parts = [
        data.event,
        data.action and f" {data.action}",
        data.repository and f" in {data.repository}",
        data.sender and f" by {data.sender}",
        subject and f": {subject}",
    ]

    return truncate_summary("".join(part for part in parts if part))


def dump_event_data(data: GitHubEventData) -> JsonObject:
    return data.model_dump(mode="json", exclude_unset=True)


def find_refetch_url(
    spec: GitHubEventSpec, key: str, payload: JsonObject
) -> str | None:
    url = read_text(read_object(payload.get(key)), "url")
    if url is not None and is_github_api_url(url):
        return url

    refetch = spec.refetch.get(key)
    path = refetch.path(payload) if refetch is not None else None

    return None if path is None else f"{GITHUB_API}{path}"


def fit_event_data(data: GitHubEventData, spec: GitHubEventSpec) -> JsonObject:
    """Leaves the largest fields out of a payload too large for an event's data, until the data fits."""

    def construct_fitted(payload: JsonObject, omitted: list[str]) -> JsonObject:
        refetched = {key: find_refetch_url(spec, key, data.payload) for key in omitted}
        update = {"payload": payload, **({"omitted": refetched} if omitted else {})}

        return dump_event_data(data.model_copy(update=update))

    return fit_largest_fields(data.payload, construct_fitted)


def read_event_delivery(
    name: str, delivery_id: str, payload: JsonObject
) -> list[SourceEvent]:
    """Reads a delivery of the webhook event `name` under the keys its trigger subscribes schedules to."""
    if not is_github_event_name(name):
        return []

    spec = GITHUB_EVENTS[name]
    scope = read_delivery_scope(spec.scope, payload)
    if scope is None:
        return []

    action = read_text(payload, "action")
    repository = read_object(payload.get("repository"))
    data = GitHubEventData(
        event=name,
        action=action,
        delivery_id=delivery_id,
        repository=read_text(repository, "full_name"),
        repository_id=read_number(repository, "id"),
        sender=read_text(read_object(payload.get("sender")), "login"),
        payload=payload,
    )

    keys = [construct_event_key(name, scope)]
    if action is not None:
        keys.append(construct_event_key(name, scope, action))

    event = TriggerEvent(
        id=f"github:delivery:{delivery_id}",
        summary=summarize_event(data),
        data=fit_event_data(data, spec),
    )

    return [
        ReportedEvent(
            event_keys=[key for key in keys if len(key) <= MAX_EVENT_KEY_LENGTH],
            event=event,
        )
    ]


def read_event_data(event: TriggerEvent | None) -> GitHubEventData | None:
    if event is None or event.data is None:
        return None

    try:
        return GitHubEventData.model_validate(event.data)
    except ValidationError:
        return None


async def fetch_omitted(token: str, url: str, pick: str | None) -> Any:
    """Fetches a field left out of a payload, or returns None once GitHub no longer has it."""
    response = await fetch_github(token, url)
    if response.status_code in GONE_STATUSES:
        return None

    if not response.is_success:
        raise construct_github_error(response, url)

    body = response.json()

    return body if pick is None else (read_object(body) or {}).get(pick)


async def read_github_event(
    task: EventTask, connection: CredentialSource
) -> GitHubEventData:
    """Reads the GitHub webhook event that started a run of one of `github_triggers()`' event triggers.

    When its payload was too large to carry whole, it fetches the fields left out with the schedule's token through
    `connection`.

    Args:
        task: The run, as `on_task` receives it.
        connection: The skill's GitHub connection.
    Returns:
        The event, with every field GitHub still has back in its `payload`.
    Raises:
        AgentJamError: If the run didn't start on a GitHub webhook event, or GitHub refused a request.
    """
    data = read_event_data(task.event)
    if data is None:
        raise AgentJamError("The task's event isn't a GitHub webhook event")

    omitted = data.omitted or {}
    refetchable = {key: url for key, url in omitted.items() if url is not None}
    if not refetchable:
        return data

    foreign = [url for url in refetchable.values() if not is_github_api_url(url)]
    if foreign:
        raise AgentJamError(f"Refusing to send a GitHub token to {foreign[0]}")

    token = await task.credentials(connection)
    refetch = GITHUB_EVENTS[data.event].refetch
    values = await asyncio.gather(
        *(
            fetch_omitted(token, url, refetch[key].pick if key in refetch else None)
            for key, url in refetchable.items()
        )
    )

    found = {
        key: value
        for key, value in zip(refetchable, values, strict=True)
        if value is not None
    }
    missing = {key: url for key, url in omitted.items() if key not in found}

    return data.model_copy(
        update={"payload": {**data.payload, **found}, "omitted": missing or None}
    )
