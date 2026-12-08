import base64
import hashlib
import hmac
import json
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Any, Generic, Literal, TypeVar, Unpack
from urllib.parse import urlencode

import httpx
from pydantic import BaseModel

from agentjam._connections import CredentialSource, OAuthConnection
from agentjam._errors import AgentJamError
from agentjam._events import (
    MAX_EVENT_KEY_LENGTH,
    EventSource,
    ReportedEvent,
    SourceDelivery,
    SourceEvent,
    SourceRequest,
    SourceResponse,
    read_source_request,
)
from agentjam._github_api import (
    REPOSITORY_PROPERTY,
    GitHubRepository,
    get_repository,
    request_github,
)
from agentjam._github_events import construct_event_triggers, read_event_delivery
from agentjam._models import WireModel
from agentjam._polling import (
    Polling,
    Watermark,
    compute_now,
    construct_interval_property,
    get_interval,
    log_error,
    parse_time,
    poll_schedule,
    truncate_summary,
)
from agentjam._presets import OAuthPlatform, OAuthPresetOptions, construct_oauth_preset
from agentjam._providers import (
    OAuthClient,
    OAuthEndpoints,
    OAuthProfile,
    Tokens,
    construct_standard_profile,
    encode_component,
)
from agentjam._types import (
    JsonObject,
    OnScheduleActive,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._watermarks import MemoryWatermarkStore, WatermarkStore

PULL_REQUESTS_PAGE_SIZE = 50

ISSUE_EVENTS_PAGE_SIZE = 100

MAX_ISSUE_EVENT_PAGES = 10


async def revoke_github_grant(tokens: Tokens, client: OAuthClient) -> None:
    credentials = base64.b64encode(
        f"{client.client_id}:{client.client_secret}".encode()
    ).decode()

    async with httpx.AsyncClient() as http:
        response = await http.request(
            "DELETE",
            f"https://api.github.com/applications/{encode_component(client.client_id)}/grant",
            headers={
                "authorization": f"Basic {credentials}",
                "accept": "application/vnd.github+json",
                "x-github-api-version": "2022-11-28",
            },
            json={"access_token": tokens.access_token},
        )

    if not response.is_success:
        raise AgentJamError(
            f"The provider refused to revoke the github grant (status {response.status_code})"
        )


def construct_github_access_url(client: OAuthClient) -> str:
    return f"https://github.com/settings/connections/applications/{encode_component(client.client_id)}"


github_profile = replace(
    construct_standard_profile(
        OAuthEndpoints(
            authorize="https://github.com/login/oauth/authorize",
            token="https://github.com/login/oauth/access_token",
        )
    ),
    implied_scopes={
        "repo": [
            "repo:status",
            "repo_deployment",
            "public_repo",
            "repo:invite",
            "security_events",
        ],
        "admin:repo_hook": ["write:repo_hook", "read:repo_hook"],
        "write:repo_hook": ["read:repo_hook"],
        "admin:org": ["write:org", "read:org"],
        "write:org": ["read:org"],
        "admin:public_key": ["write:public_key", "read:public_key"],
        "write:public_key": ["read:public_key"],
        "user": ["read:user", "user:email", "user:follow"],
        "project": ["read:project"],
        "write:packages": ["read:packages"],
        "admin:gpg_key": ["write:gpg_key", "read:gpg_key"],
        "write:gpg_key": ["read:gpg_key"],
    },
    lost_grant_errors=["invalid_grant", "bad_refresh_token"],
    revoke_tokens=revoke_github_grant,
    construct_access_url=construct_github_access_url,
)
"""How to run the flow of a GitHub OAuth app, whose broader scopes imply narrower ones, such as `repo` implying `public_repo`."""


def construct_github_app_profile(slug: str) -> OAuthProfile:
    """Builds the profile of the GitHub App with `slug`, whose link opens its installation page to pick repositories and authorize in one visit."""
    installation = f"https://github.com/apps/{encode_component(slug)}/installations/new"

    return replace(
        github_profile,
        endpoints=github_profile.endpoints.model_copy(
            update={"authorize": installation}
        ),
        # WARNING: GitHub's installation page drops PKCE challenges, so the code exchange can't send a verifier.
        pkce=False,
        implied_scopes={},
        construct_access_url=lambda _: installation,
    )


GITHUB_ICON = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>'

GITHUB = OAuthPlatform(
    provider="github",
    profile=github_profile,
    prefix="GITHUB",
    label="GitHub",
    icon=GITHUB_ICON,
)


def github_connection(
    *, scopes: list[str], **options: Unpack[OAuthPresetOptions]
) -> OAuthConnection:
    """Connects a skill to a human's GitHub account through an OAuth app.

    The client settings left out are read from `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `GITHUB_REDIRECT_URI`.

    Args:
        scopes: The scopes to request, such as `repo`.
        **options: The client settings that override the environment's.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If a client setting is neither passed nor set in the environment.
    """
    return construct_oauth_preset(GITHUB, scopes, options)


def github_app_connection(
    *, slug: str, **options: Unpack[OAuthPresetOptions]
) -> OAuthConnection:
    """Connects a skill to a human's GitHub account through the GitHub App with `slug`, whose permissions decide what it reaches.

    The client settings left out are read from `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and
    `GITHUB_APP_REDIRECT_URI`.

    Args:
        slug: The app's slug, as its public page URL shows it.
        **options: The client settings that override the environment's.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If a client setting is neither passed nor set in the environment.
    """
    app = OAuthPlatform(
        provider="github-app",
        profile=construct_github_app_profile(slug),
        prefix="GITHUB_APP",
        label="GitHub",
        icon=GITHUB_ICON,
    )

    return construct_oauth_preset(app, [], options)


class GitHubPullRequestData(WireModel):
    """A pull request, as the `task.event.data` of a `pull_request_opened` run."""

    repository: str
    """The repository, as `owner/name`."""
    repository_id: int
    number: int
    title: str
    url: str
    author: str | None
    """The login of the pull request's author, unless their account was deleted."""
    draft: bool
    fork: bool
    """Whether the pull request's branch lives in a fork, or in a fork that was deleted."""
    base_branch: str
    head_branch: str
    head_sha: str


class GitHubMergedPullRequestData(GitHubPullRequestData):
    """A merged pull request, as the `task.event.data` of a `pull_request_merged` run."""

    merged_at: str
    merge_commit_sha: str | None


class GitHubIssueAssignedData(WireModel):
    """An issue assigned to the schedule's user or labeled with its label, as the `task.event.data` of an `issue_assigned` run."""

    repository: str
    """The repository, as `owner/name`."""
    repository_id: int
    number: int
    title: str
    url: str
    action: Literal["assigned", "labeled"]
    """What the issue event changed."""
    assignee: str | None = None
    """The login of the user the issue was assigned to, when `action` is `assigned`."""
    label: str | None = None
    """The label added to the issue, when `action` is `labeled`."""


class GitHubUser(BaseModel):
    login: str


class GitHubForkRepository(BaseModel):
    id: int


class GitHubHead(BaseModel):
    ref: str
    sha: str
    repo: GitHubForkRepository | None


class GitHubBase(BaseModel):
    ref: str


class GitHubPullRequest(BaseModel):
    number: int
    title: str
    html_url: str
    draft: bool | None = None
    user: GitHubUser | None
    created_at: str
    merged_at: str | None
    merge_commit_sha: str | None
    head: GitHubHead
    base: GitHubBase


class GitHubIssue(BaseModel):
    number: int
    title: str
    html_url: str
    pull_request: dict[str, Any] | None = None


class GitHubLabel(BaseModel):
    name: str


class GitHubIssueEvent(BaseModel):
    id: int
    event: str
    created_at: str
    issue: GitHubIssue | None = None
    assignee: GitHubUser | None = None
    label: GitHubLabel | None = None


class PullRequestDelivery(BaseModel):
    action: str | None = None
    repository: GitHubRepository | None = None
    pull_request: GitHubPullRequest | None = None


Item = TypeVar("Item", bound=BaseModel)


@dataclass(frozen=True, kw_only=True)
class Page(Generic[Item]):
    items: list[Item]
    etag: str | None


@dataclass(frozen=True, kw_only=True)
class IssueEvents:
    etag: str | None
    events: list[GitHubIssueEvent]


def is_signed(secret: str, headers: httpx.Headers, body: str) -> bool:
    digest = hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest()
    signature = headers.get("x-hub-signature-256", "")

    return hmac.compare_digest(signature.encode(), f"sha256={digest}".encode())


async def list_page(
    token: str, path: str, etag: str | None, kind: type[Item]
) -> Page[Item] | None:
    """Lists a page of `path`, or returns None when GitHub says it hasn't changed since `etag`, which costs no rate limit."""
    response = await request_github(token, path, etag)
    if response.status_code == 304:
        return None

    items = [kind.model_validate(item) for item in response.json()]

    return Page(items=items, etag=response.headers.get("etag"))


def is_later(time: str, since: str) -> bool:
    return parse_time(time) > parse_time(since)


def is_match(value: str | None, wanted: str | None) -> bool:
    return wanted is not None and value is not None and value.lower() == wanted.lower()


def construct_pull_request_data(
    repository: GitHubRepository, pull_request: GitHubPullRequest
) -> GitHubPullRequestData:
    head_repository = pull_request.head.repo

    return GitHubPullRequestData(
        repository=repository.full_name,
        repository_id=repository.id,
        number=pull_request.number,
        title=pull_request.title,
        url=pull_request.html_url,
        author=pull_request.user.login if pull_request.user is not None else None,
        draft=pull_request.draft or False,
        fork=head_repository is None or head_repository.id != repository.id,
        base_branch=pull_request.base.ref,
        head_branch=pull_request.head.ref,
        head_sha=pull_request.head.sha,
    )


# Invariant: the id leaves out whether the pull request was a draft, so a draft that ran when it opened doesn't run again once it's ready.
def construct_opened_event(data: GitHubPullRequestData) -> TriggerEvent:
    return TriggerEvent(
        id=f"github:{data.repository_id}#{data.number}",
        summary=truncate_summary(
            f"Pull request #{data.number} opened in {data.repository}: {data.title}"
        ),
        data=data.model_dump(mode="json"),
    )


def construct_merged_event(
    repository: GitHubRepository, pull_request: GitHubPullRequest, merged_at: str
) -> TriggerEvent:
    data = GitHubMergedPullRequestData(
        **dict(construct_pull_request_data(repository, pull_request)),
        merged_at=merged_at,
        merge_commit_sha=pull_request.merge_commit_sha,
    )

    return TriggerEvent(
        id=f"github:{data.repository_id}#{data.number}:merged",
        summary=truncate_summary(
            f"Pull request #{data.number} merged into {data.base_branch} in {data.repository}: {data.title}"
        ),
        data=data.model_dump(mode="json"),
    )


def read_issue_change(
    issue_event: GitHubIssueEvent, config: JsonObject
) -> JsonObject | None:
    login = issue_event.assignee.login if issue_event.assignee is not None else None
    name = issue_event.label.name if issue_event.label is not None else None
    if issue_event.event == "assigned" and is_match(login, config.get("assignee")):
        return {"action": "assigned", "assignee": login}

    if issue_event.event == "labeled" and is_match(name, config.get("label")):
        return {"action": "labeled", "label": name}

    return None


def read_assignment(
    repository: GitHubRepository, issue_event: GitHubIssueEvent, config: JsonObject
) -> TriggerEvent | None:
    issue = issue_event.issue
    change = read_issue_change(issue_event, config)
    if issue is None or issue.pull_request is not None or change is None:
        return None

    data = GitHubIssueAssignedData(
        repository=repository.full_name,
        repository_id=repository.id,
        number=issue.number,
        title=issue.title,
        url=issue.html_url,
        **change,
    )
    action = (
        f"assigned to {data.assignee}"
        if data.action == "assigned"
        else f"labeled {data.label}"
    )

    return TriggerEvent(
        id=f"github:{repository.id}#{issue.number}@{issue_event.id}",
        summary=truncate_summary(
            f"Issue #{issue.number} in {repository.full_name} {action}: {issue.title}"
        ),
        data=data.to_wire(),
    )


def construct_opened_key(repository_id: int, *, draft: bool, fork: bool) -> str:
    prefix = ("fork_" if fork else "") + ("draft_" if draft else "")

    return f"github:{repository_id}:{prefix}pull_request_opened"


def construct_merged_key(repository_id: int, branch: str) -> str:
    return f"github:{repository_id}:pull_request_merged:{branch}"


def read_delivery(delivery: PullRequestDelivery) -> list[SourceEvent]:
    repository, pull_request = delivery.repository, delivery.pull_request
    if repository is None or pull_request is None:
        return []

    data = construct_pull_request_data(repository, pull_request)
    is_opened = delivery.action == "opened" or (
        delivery.action == "ready_for_review" and not data.draft
    )
    if is_opened:
        event_keys = [
            construct_opened_key(repository.id, draft=data.draft, fork=data.fork)
        ]

        return [
            ReportedEvent(event_keys=event_keys, event=construct_opened_event(data))
        ]

    if delivery.action != "closed" or pull_request.merged_at is None:
        return []

    merged_key = construct_merged_key(repository.id, data.base_branch)
    if len(merged_key) > MAX_EVENT_KEY_LENGTH:
        return []

    event = construct_merged_event(repository, pull_request, pull_request.merged_at)

    return [ReportedEvent(event_keys=[merged_key], event=event)]


class GitHubWebhooks:
    """Reads the webhook deliveries of a GitHub App or repository, verifying each one's signature."""

    def __init__(self, secret: str) -> None:
        self._secret = secret

    async def receive(self, request: SourceRequest | httpx.Request) -> SourceDelivery:
        """Verifies a GitHub delivery and reads the events it carries.

        Args:
            request: GitHub's delivery.

        Returns:
            The answer to send GitHub, and the events to dispatch.
        """
        received = await read_source_request(request)
        if not is_signed(self._secret, received.headers, received.body):
            return SourceDelivery(
                response=SourceResponse(status=401, body="Invalid GitHub signature")
            )

        name = received.headers.get("x-github-event", "")
        delivery_id = received.headers.get("x-github-delivery")
        payload = json.loads(received.body)
        pull_requests = (
            read_delivery(PullRequestDelivery.model_validate(payload))
            if name == "pull_request"
            else []
        )
        events = (
            []
            if delivery_id is None
            else read_event_delivery(name, delivery_id, payload)
        )

        return SourceDelivery(
            response=SourceResponse(status=200), events=[*pull_requests, *events]
        )


def github_webhooks(*, secret: str) -> EventSource:
    """Reads the webhook deliveries of a GitHub App or repository, for `agent.receive_events()` at the webhook's URL.

    It verifies each delivery's `X-Hub-Signature-256` in constant time, and reads every event under the keys the event
    triggers of `github_triggers()` subscribe to, plus opened, ready for review and merged pull requests with the same
    ids their polls fire.

    Args:
        secret: The secret of the webhook, which signs each delivery.

    Returns:
        An event source for GitHub's deliveries.
    """
    return GitHubWebhooks(secret)


def list_opened_keys(repository_id: int, *, drafts: bool, forks: bool) -> list[str]:
    return [
        construct_opened_key(repository_id, draft=draft, fork=fork)
        for fork in [False, *([True] if forks else [])]
        for draft in [False, *([True] if drafts else [])]
    ]


def watch_opened(polling: Polling) -> OnScheduleActive:
    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        include_drafts = bool(schedule.config.get("includeDrafts", False))
        include_forks = bool(schedule.config.get("includeForks", False))
        repository = await get_repository(
            await context.credentials(polling.connection), schedule.config["repository"]
        )

        def is_watched(data: GitHubPullRequestData) -> bool:
            return (include_drafts or not data.draft) and (
                include_forks or not data.fork
            )

        async def poll(watermark: Watermark) -> None:
            since, etag = watermark.current["since"], watermark.current["etag"]
            page = await list_page(
                await context.credentials(polling.connection),
                f"/repos/{repository.full_name}/pulls?state=open&sort=created&direction=desc&per_page={PULL_REQUESTS_PAGE_SIZE}",
                etag,
                GitHubPullRequest,
            )
            if page is None:
                return

            opened = sorted(
                (
                    (
                        pull_request.created_at,
                        construct_pull_request_data(repository, pull_request),
                    )
                    for pull_request in page.items
                    if is_later(pull_request.created_at, since)
                ),
                key=lambda entry: parse_time(entry[0]),
            )
            for created_at, data in opened:
                if is_watched(data):
                    await context.fire(construct_opened_event(data))
                    await watermark.advance(since=created_at)

            await watermark.advance(etag=page.etag)

        stop = await poll_schedule(
            schedule=schedule,
            watermarks=polling.watermarks,
            initial={"since": compute_now(), "etag": None},
            interval_minutes=get_interval(schedule, polling),
            target=f"{repository.full_name} for opened pull requests",
            on_error=polling.on_error,
            poll=poll,
        )
        event_keys = list_opened_keys(
            repository.id, drafts=include_drafts, forks=include_forks
        )

        return TriggerActivation(event_keys=event_keys, stop=stop)

    return activate


def watch_merged(polling: Polling) -> OnScheduleActive:
    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        repository = await get_repository(
            await context.credentials(polling.connection), schedule.config["repository"]
        )
        branch = schedule.config.get("branch") or repository.default_branch
        query = urlencode(
            {
                "state": "closed",
                "base": branch,
                "sort": "updated",
                "direction": "desc",
                "per_page": PULL_REQUESTS_PAGE_SIZE,
            }
        )

        async def poll(watermark: Watermark) -> None:
            since, etag = watermark.current["since"], watermark.current["etag"]
            page = await list_page(
                await context.credentials(polling.connection),
                f"/repos/{repository.full_name}/pulls?{query}",
                etag,
                GitHubPullRequest,
            )
            if page is None:
                return

            merged = sorted(
                (
                    (pull_request.merged_at, pull_request)
                    for pull_request in page.items
                    if pull_request.merged_at is not None
                    and is_later(pull_request.merged_at, since)
                ),
                key=lambda entry: parse_time(entry[0]),
            )
            for merged_at, pull_request in merged:
                await context.fire(
                    construct_merged_event(repository, pull_request, merged_at)
                )
                await watermark.advance(since=merged_at)

            await watermark.advance(etag=page.etag)

        stop = await poll_schedule(
            schedule=schedule,
            watermarks=polling.watermarks,
            initial={"since": compute_now(), "etag": None},
            interval_minutes=get_interval(schedule, polling),
            target=f"{repository.full_name} for pull requests merged into {branch}",
            on_error=polling.on_error,
            poll=poll,
        )

        return TriggerActivation(
            event_keys=[construct_merged_key(repository.id, branch)], stop=stop
        )

    return activate


async def list_issue_events(
    token: str, repository: str, cursor: int, etag: str | None
) -> IssueEvents | None:
    """Lists the issue events newer than `cursor`, oldest first, paging back to it, or only the newest page for a new watch."""
    events: list[GitHubIssueEvent] = []
    first_etag: str | None = None

    for number in range(1, MAX_ISSUE_EVENT_PAGES + 1):
        answer = await list_page(
            token,
            f"/repos/{repository}/issues/events?per_page={ISSUE_EVENTS_PAGE_SIZE}&page={number}",
            etag if number == 1 else None,
            GitHubIssueEvent,
        )
        if answer is None:
            return None

        if number == 1:
            first_etag = answer.etag

        events.extend(answer.items)
        is_last_page = len(answer.items) < ISSUE_EVENTS_PAGE_SIZE
        reached_cursor = any(item.id <= cursor for item in answer.items)
        if cursor == 0 or is_last_page or reached_cursor:
            break

    newer = sorted(
        (event for event in events if event.id > cursor), key=lambda event: event.id
    )

    return IssueEvents(etag=first_etag, events=newer)


def watch_assigned(polling: Polling) -> OnScheduleActive:
    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        config = schedule.config
        if config.get("assignee") is None and config.get("label") is None:
            raise AgentJamError(
                "An issue_assigned schedule needs an assignee, a label or both to watch for"
            )

        repository = await get_repository(
            await context.credentials(polling.connection), config["repository"]
        )

        async def poll(watermark: Watermark) -> None:
            since, cursor = watermark.current["since"], watermark.current["cursor"]
            listed = await list_issue_events(
                await context.credentials(polling.connection),
                repository.full_name,
                cursor,
                watermark.current["etag"],
            )
            if listed is None:
                return

            for issue_event in listed.events:
                assignment = (
                    read_assignment(repository, issue_event, config)
                    if is_later(issue_event.created_at, since)
                    else None
                )
                if assignment is None:
                    continue

                await context.fire(assignment)
                await watermark.advance(cursor=issue_event.id)

            newest = listed.events[-1].id if listed.events else cursor
            await watermark.advance(cursor=newest, etag=listed.etag)

        stop = await poll_schedule(
            schedule=schedule,
            watermarks=polling.watermarks,
            initial={"since": compute_now(), "etag": None, "cursor": 0},
            interval_minutes=get_interval(schedule, polling),
            target=f"{repository.full_name} for assigned issues",
            on_error=polling.on_error,
            poll=poll,
        )

        return TriggerActivation(stop=stop)

    return activate


def github_triggers(
    connection: CredentialSource,
    *,
    watermarks: WatermarkStore | None = None,
    poll_interval_minutes: float = 2,
    on_error: Callable[[Exception], None] = log_error,
) -> dict[str, Trigger]:
    """Triggers that run a schedule on GitHub activity, for a skill whose connections include `connection`.

    The polling triggers check with the schedule's token from where `watermarks` says they left off, while the event
    trigger named after each GitHub webhook event, such as `issue_comment`, runs on the deliveries `github_webhooks()` reads.

    Args:
        connection: The skill's GitHub connection, such as one for a GitHub App.
        watermarks: Where polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`, which forgets it on exit.
        poll_interval_minutes: How often a schedule that doesn't set `pollIntervalMinutes` polls GitHub.
        on_error: Handles a failed poll, which is tried again at the next interval. Defaults to logging it.

    Returns:
        The `pull_request_opened`, `pull_request_merged` and `issue_assigned` triggers, and one per webhook event.
    """
    polling = Polling(
        connection=connection,
        watermarks=watermarks if watermarks is not None else MemoryWatermarkStore(),
        poll_interval_minutes=poll_interval_minutes,
        on_error=on_error,
    )

    return {
        **construct_event_triggers(connection),
        "pull_request_opened": Trigger(
            description="A pull request is opened in a GitHub repository, or a draft is marked ready for review",
            config={
                "type": "object",
                "properties": {
                    "repository": REPOSITORY_PROPERTY,
                    "includeDrafts": {
                        "type": "boolean",
                        "description": "Whether to run when a draft is opened, rather than once it's marked ready for review",
                    },
                    "includeForks": {
                        "type": "boolean",
                        "description": "Whether to also run on pull requests from forks",
                    },
                    "pollIntervalMinutes": construct_interval_property(
                        "opened pull requests a webhook missed"
                    ),
                },
                "required": ["repository"],
            },
            event=GitHubPullRequestData,
            on_schedule_active=watch_opened(polling),
        ),
        "pull_request_merged": Trigger(
            description="A pull request is merged into a GitHub repository's default branch, or into another branch",
            config={
                "type": "object",
                "properties": {
                    "repository": REPOSITORY_PROPERTY,
                    "branch": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 200,
                        "description": "The branch to watch merges into. Defaults to the repository's default branch",
                    },
                    "pollIntervalMinutes": construct_interval_property(
                        "merged pull requests a webhook missed"
                    ),
                },
                "required": ["repository"],
            },
            event=GitHubMergedPullRequestData,
            on_schedule_active=watch_merged(polling),
        ),
        "issue_assigned": Trigger(
            description="An issue in a GitHub repository is assigned to a user or labeled with a label",
            config={
                "type": "object",
                "properties": {
                    "repository": REPOSITORY_PROPERTY,
                    "assignee": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Runs when an issue is assigned to this GitHub user, such as a bot account",
                    },
                    "label": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Runs when this label is added to an issue",
                    },
                    "pollIntervalMinutes": construct_interval_property(
                        "assigned issues"
                    ),
                },
                "required": ["repository"],
                "anyOf": [{"required": ["assignee"]}, {"required": ["label"]}],
            },
            event=GitHubIssueAssignedData,
            on_schedule_active=watch_assigned(polling),
        ),
    }
