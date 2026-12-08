import hashlib
import hmac
import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Unpack
from urllib.parse import urlencode

import httpx
from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

from agentjam._connections import CredentialSource, OAuthConnection
from agentjam._events import (
    EventSource,
    SourceDelivery,
    SourceRequest,
    SourceResponse,
    read_source_request,
)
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
from agentjam._providers import OAuthEndpoints, construct_standard_profile
from agentjam._sentry_api import (
    ORGANIZATION_PROPERTY,
    REGION_PROPERTY,
    SLUG_PATTERN,
    SentryRegion,
    request_sentry,
)
from agentjam._sentry_events import construct_webhook_triggers, read_sentry_webhook
from agentjam._types import (
    JsonObject,
    OnScheduleActive,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._utils import format_time
from agentjam._watermarks import MemoryWatermarkStore, WatermarkStore

sentry_profile = construct_standard_profile(
    OAuthEndpoints(
        authorize="https://sentry.io/oauth/authorize/",
        token="https://sentry.io/oauth/token/",
    )
)
"""How to run Sentry's OAuth flow, which follows the standard."""

SENTRY_ICON = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z"/></svg>'

SENTRY = OAuthPlatform(
    provider="sentry",
    profile=sentry_profile,
    prefix="SENTRY",
    label="Sentry",
    icon=SENTRY_ICON,
)

ISSUES_PAGE_SIZE = 100

OVERLAP = timedelta(minutes=2)


class SentryErrorData(WireModel):
    """A new Sentry issue, as the `task.event.data` of an `error_reported` run."""

    region: SentryRegion
    organization: str
    project: str
    issue_id: str
    short_id: str
    """The issue's id as Sentry shows it, such as `SHOP-1A`."""
    title: str
    culprit: str | None
    level: str
    url: str
    first_seen: str


class SentryIssue(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel)

    id: str
    short_id: str
    title: str
    culprit: str | None
    permalink: str
    level: str
    first_seen: str


@dataclass(frozen=True, kw_only=True)
class SentryProject:
    region: SentryRegion
    organization: str
    project: str


def read_project(config: JsonObject) -> SentryProject:
    return SentryProject(
        region=config.get("region") or "us",
        organization=config["organization"],
        project=config["project"],
    )


async def list_new_issues(
    token: str, project: SentryProject, first_seen_after: datetime
) -> list[SentryIssue]:
    query = urlencode(
        {
            "query": f"is:unresolved firstSeen:>{format_time(first_seen_after)}",
            "sort": "new",
            "limit": ISSUES_PAGE_SIZE,
        }
    )
    issues = await request_sentry(
        token,
        project.region,
        f"/api/0/projects/{project.organization}/{project.project}/issues/?{query}",
    )

    return [SentryIssue.model_validate(issue) for issue in issues]


def construct_error_event(project: SentryProject, issue: SentryIssue) -> TriggerEvent:
    data = SentryErrorData(
        region=project.region,
        organization=project.organization,
        project=project.project,
        issue_id=issue.id,
        short_id=issue.short_id,
        title=issue.title,
        culprit=issue.culprit,
        level=issue.level,
        url=issue.permalink,
        first_seen=issue.first_seen,
    )

    return TriggerEvent(
        id=f"sentry:{project.region}:{project.organization}:{issue.id}",
        summary=truncate_summary(f"New Sentry error {issue.short_id}: {issue.title}"),
        data=data.model_dump(mode="json"),
    )


def watch_project(polling: Polling) -> OnScheduleActive:
    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        project = read_project(schedule.config)

        async def poll(watermark: Watermark) -> None:
            started_at = compute_now()
            since = parse_time(watermark.current["since"])
            checked_at = parse_time(watermark.current["checkedAt"])

            issues = await list_new_issues(
                await context.credentials(polling.connection),
                project,
                max(since, checked_at - OVERLAP),
            )
            fresh = sorted(
                (issue for issue in issues if parse_time(issue.first_seen) > since),
                key=lambda issue: parse_time(issue.first_seen),
            )
            for issue in fresh:
                await context.fire(construct_error_event(project, issue))

            await watermark.advance(checkedAt=started_at)

        now = compute_now()
        stop = await poll_schedule(
            schedule=schedule,
            watermarks=polling.watermarks,
            initial={"since": now, "checkedAt": now},
            interval_minutes=get_interval(schedule, polling),
            target=f"{project.organization}/{project.project} for new Sentry errors",
            on_error=polling.on_error,
            poll=poll,
        )

        return TriggerActivation(stop=stop)

    return activate


def sentry_connection(
    *, scopes: list[str], **options: Unpack[OAuthPresetOptions]
) -> OAuthConnection:
    """Connects a skill to a human's Sentry organization.

    `sentry_triggers()` needs the `event:read`, `project:read` and `org:read` scopes. The client settings left out are
    read from `SENTRY_CLIENT_ID`, `SENTRY_CLIENT_SECRET` and `SENTRY_REDIRECT_URI`.

    Args:
        scopes: The scopes to request.
        **options: The client settings that override the environment's.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If a client setting is neither passed nor set in the environment.
    """
    return construct_oauth_preset(SENTRY, scopes, options)


def is_signed(secret: str, headers: httpx.Headers, body: str) -> bool:
    digest = hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest()
    signature = headers.get("sentry-hook-signature", "")

    return hmac.compare_digest(signature.encode(), digest.encode())


class SentryWebhooks:
    """Reads the webhooks of a Sentry integration, verifying each one's signature."""

    def __init__(self, secret: str) -> None:
        self._secret = secret

    async def receive(self, request: SourceRequest | httpx.Request) -> SourceDelivery:
        """Verifies a Sentry webhook and reads the events it carries.

        Args:
            request: Sentry's webhook request.

        Returns:
            The answer to send Sentry, and the events to dispatch.
        """
        received = await read_source_request(request)
        if not is_signed(self._secret, received.headers, received.body):
            return SourceDelivery(
                response=SourceResponse(status=401, body="Invalid Sentry signature")
            )

        resource = received.headers.get("sentry-hook-resource", "")
        request_id = received.headers.get("request-id")
        payload = json.loads(received.body)
        events = (
            []
            if request_id is None
            else read_sentry_webhook(resource, request_id, payload)
        )

        return SourceDelivery(response=SourceResponse(status=200), events=events)


def sentry_webhooks(*, secret: str) -> EventSource:
    """Reads the webhooks of your Sentry integration, for `agent.receive_events()` at its webhook URL.

    It verifies each request's `Sentry-Hook-Signature` in constant time, and reads it under the keys the webhook
    triggers of `sentry_triggers()` subscribe to.

    Args:
        secret: The integration's client secret, which signs each webhook.

    Returns:
        An event source for Sentry's webhooks.
    """
    return SentryWebhooks(secret)


def sentry_triggers(
    connection: CredentialSource,
    *,
    watermarks: WatermarkStore | None = None,
    poll_interval_minutes: float = 1,
    on_error: Callable[[Exception], None] = log_error,
    integration: str | None = None,
) -> dict[str, Trigger]:
    """Triggers that run a schedule on a Sentry organization's activity, for a skill whose connections include `connection`.

    The connection needs the `event:read`, `project:read` and `org:read` scopes. `error_reported` polls with the
    schedule's token from where `watermarks` says it left off, once per new unresolved issue, which a regression
    doesn't repeat. The trigger named after each webhook resource, such as `issue`, runs on the webhooks
    `sentry_webhooks()` reads from the organization's install of `integration`.

    Args:
        connection: The skill's Sentry connection.
        watermarks: Where polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`, which forgets it on exit.
        poll_interval_minutes: How often a schedule that doesn't set `pollIntervalMinutes` polls Sentry.
        on_error: Handles a failed poll, which is tried again at the next interval. Defaults to logging it.
        integration: The slug of your Sentry integration, whose webhooks `sentry_webhooks()` reads. The webhook
            triggers need it.

    Returns:
        The `error_reported` trigger, and one per webhook resource, for a skill's `triggers`.
    """
    polling = Polling(
        connection=connection,
        watermarks=watermarks if watermarks is not None else MemoryWatermarkStore(),
        poll_interval_minutes=poll_interval_minutes,
        on_error=on_error,
    )

    return {
        **construct_webhook_triggers(connection, integration),
        "error_reported": Trigger(
            description="Sentry sees a new unresolved issue in a project",
            config={
                "type": "object",
                "properties": {
                    "region": REGION_PROPERTY,
                    "organization": ORGANIZATION_PROPERTY,
                    "project": {
                        "type": "string",
                        "pattern": SLUG_PATTERN,
                        "description": "The slug of the Sentry project to watch",
                    },
                    "pollIntervalMinutes": construct_interval_property("new errors"),
                },
                "required": ["organization", "project"],
            },
            event=SentryErrorData,
            on_schedule_active=watch_project(polling),
        ),
    }
