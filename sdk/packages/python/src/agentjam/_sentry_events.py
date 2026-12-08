from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal, TypeAlias, TypeGuard, get_args

from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._events import (
    MAX_EVENT_KEY_LENGTH,
    MAX_EVENT_KEYS,
    ReportedEvent,
    SourceEvent,
    fit_largest_fields,
)
from agentjam._models import WireModel
from agentjam._polling import truncate_summary
from agentjam._providers import encode_component
from agentjam._sentry_api import (
    ORGANIZATION_PROPERTY,
    REGION_PROPERTY,
    SLUG_PATTERN,
    SentryRegion,
    request_sentry,
)
from agentjam._types import (
    JsonObject,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)

SentryResourceName: TypeAlias = Literal[
    "issue", "error", "comment", "event_alert", "metric_alert"
]
"""A Sentry webhook resource that `sentry_triggers()` has a trigger for, such as `issue`."""


class SentryEventData(WireModel):
    """A Sentry webhook, as the `task.event.data` of a run of one of the webhook triggers `sentry_triggers()` returns."""

    resource: SentryResourceName
    action: str
    """What happened, such as `created`."""
    request_id: str
    """The webhook request's `Request-ID`."""
    installation: str
    """The uuid of the integration's installation in the organization."""
    actor: str | None
    """The name of the user or integration that caused the webhook, or `Sentry` for what Sentry did itself."""
    data: JsonObject
    """The webhook's `data`, without the fields `omitted` names."""
    omitted: list[str] | None = None
    """The fields of the resource left out of a webhook over 64 KB, largest first."""


@dataclass(frozen=True)
class SentryResourceSpec:
    description: str
    actions: tuple[str, ...]
    reference: Literal["slug", "id"]
    """Whether the resource's webhooks name their projects by slug or by id."""
    read_projects: Callable[[JsonObject], list[str]]
    read_subject: Callable[[JsonObject], str | None]
    item: str | None = None
    """The field of `data` that holds the resource, whose largest fields an oversized webhook leaves out."""


def read_object(value: object) -> JsonObject | None:
    return value if isinstance(value, dict) else None


def read_path(value: object, path: tuple[str, ...]) -> object:
    for key in path:
        value = (read_object(value) or {}).get(key)

    return value


def read_text(*path: str) -> Callable[[JsonObject], str | None]:
    def read(data: JsonObject) -> str | None:
        value = read_path(data, path)

        return value if isinstance(value, str) else None

    return read


def is_reference(value: object) -> TypeGuard[str | int]:
    return isinstance(value, str | int) and not isinstance(value, bool)


def read_references(*path: str) -> Callable[[JsonObject], list[str]]:
    def read(data: JsonObject) -> list[str]:
        value = read_path(data, path)
        references = value if isinstance(value, list) else [value]

        return [str(reference) for reference in references if is_reference(reference)]

    return read


def read_issue_subject(data: JsonObject) -> str | None:
    parts = [read_text("issue", "shortId")(data), read_text("issue", "title")(data)]

    return " ".join(part for part in parts if part) or None


SENTRY_RESOURCES: dict[SentryResourceName, SentryResourceSpec] = {
    "issue": SentryResourceSpec(
        "A Sentry issue is created, resolved, assigned, archived, or unresolved",
        ("created", "resolved", "assigned", "archived", "unresolved"),
        "slug",
        read_references("issue", "project", "slug"),
        read_issue_subject,
        item="issue",
    ),
    "error": SentryResourceSpec(
        "Sentry receives an error event, in an organization on a Business or Enterprise plan",
        ("created",),
        "id",
        read_references("error", "project"),
        read_text("error", "title"),
        item="error",
    ),
    "comment": SentryResourceSpec(
        "A comment on a Sentry issue is created, updated, or deleted",
        ("created", "updated", "deleted"),
        "slug",
        read_references("project_slug"),
        read_text("comment"),
    ),
    "event_alert": SentryResourceSpec(
        "A Sentry issue alert that notifies the integration fires",
        ("triggered",),
        "id",
        read_references("event", "project"),
        read_text("triggered_rule"),
        item="event",
    ),
    "metric_alert": SentryResourceSpec(
        "A Sentry metric alert that notifies the integration turns critical or warning, or resolves",
        ("critical", "warning", "resolved"),
        "slug",
        read_references("metric_alert", "alert_rule", "projects"),
        read_text("description_title"),
        item="metric_alert",
    ),
}


def is_sentry_resource_name(name: str) -> TypeGuard[SentryResourceName]:
    return name in get_args(SentryResourceName)


def construct_sentry_key(
    installation: str,
    resource: SentryResourceName,
    action: str | None = None,
    project: str | None = None,
) -> str:
    action_suffix = "" if action is None else f".{action}"
    project_suffix = "" if project is None else f":{project}"

    return f"sentry:{installation}:{resource}{action_suffix}{project_suffix}"


def read_region(config: JsonObject) -> SentryRegion:
    return config.get("region") or "us"


async def find_installation(token: str, config: JsonObject, integration: str) -> str:
    organization = config["organization"]
    installations = await request_sentry(
        token,
        read_region(config),
        f"/api/0/organizations/{encode_component(organization)}/sentry-app-installations/",
    )

    installed = next(
        (each for each in installations if each["app"]["slug"] == integration), None
    )
    if installed is None:
        raise AgentJamError(
            f"The Sentry integration {integration} isn't installed in {organization}, so install it at "
            f"https://sentry.io/sentry-apps/{integration}/external-install/"
        )

    return str(installed["uuid"])


async def read_schedule_project(
    token: str, config: JsonObject, reference: Literal["slug", "id"]
) -> str | None:
    project = config.get("project")
    if project is None:
        return None

    found = await request_sentry(
        token,
        read_region(config),
        f"/api/0/projects/{encode_component(config['organization'])}/{encode_component(project)}/",
    )

    return str(found["id"] if reference == "id" else found["slug"])


def construct_webhook_trigger(
    resource: SentryResourceName,
    connection: CredentialSource,
    integration: str | None,
) -> Trigger:
    spec = SENTRY_RESOURCES[resource]

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        if integration is None:
            raise AgentJamError(
                "Pass your Sentry integration's slug to sentry_triggers() as `integration` to watch its webhooks"
            )

        token = await context.credentials(connection)
        installation = await find_installation(token, schedule.config, integration)
        project = await read_schedule_project(token, schedule.config, spec.reference)
        actions: list[str | None] = schedule.config.get("actions") or [None]

        return TriggerActivation(
            event_keys=[
                construct_sentry_key(installation, resource, action, project)
                for action in actions
            ]
        )

    return Trigger(
        description=spec.description,
        config={
            "type": "object",
            "properties": {
                "region": REGION_PROPERTY,
                "organization": ORGANIZATION_PROPERTY,
                "project": {
                    "type": "string",
                    "pattern": SLUG_PATTERN,
                    "description": "The slug of the Sentry project to watch. Leave it out to watch every project",
                },
                "actions": {
                    "type": "array",
                    "items": {"type": "string", "enum": list(spec.actions)},
                    "minItems": 1,
                    "uniqueItems": True,
                    "description": "The actions to run on. Leave it out to run on every action",
                },
            },
            "required": ["organization"],
        },
        on_schedule_active=activate,
    )


def construct_webhook_triggers(
    connection: CredentialSource, integration: str | None
) -> dict[str, Trigger]:
    """One trigger per Sentry webhook resource, named after it."""
    return {
        name: construct_webhook_trigger(name, connection, integration)
        for name in SENTRY_RESOURCES
    }


def summarize_event(data: SentryEventData, subject: str | None) -> str:
    actor = f" by {data.actor}" if data.actor else ""
    about = f": {subject}" if subject else ""

    return truncate_summary(f"Sentry {data.resource} {data.action}{actor}{about}")


def fit_event_data(data: SentryEventData, item: str | None) -> JsonObject:
    """Leaves the largest fields of the resource out of a webhook too large for an event's data, until the data fits."""
    resource = None if item is None else read_object(data.data.get(item))

    def construct_fitted(kept: JsonObject, omitted: list[str]) -> JsonObject:
        fitted = kept if item is None or resource is None else {**data.data, item: kept}
        update = {"data": fitted, **({"omitted": omitted} if omitted else {})}

        return data.model_copy(update=update).model_dump(
            mode="json", exclude_unset=True
        )

    return fit_largest_fields(
        data.data if resource is None else resource, construct_fitted
    )


def read_sentry_webhook(
    resource: str, request_id: str, payload: JsonObject
) -> list[SourceEvent]:
    """Reads a webhook about `resource` under the keys its trigger subscribes schedules to."""
    if not is_sentry_resource_name(resource):
        return []

    installation = read_text("installation", "uuid")(payload)
    action = read_text("action")(payload)
    fields = read_object(payload.get("data"))
    if not installation or not action or fields is None:
        return []

    spec = SENTRY_RESOURCES[resource]
    data = SentryEventData(
        resource=resource,
        action=action,
        request_id=request_id,
        installation=installation,
        actor=read_text("actor", "name")(payload),
        data=fields,
    )

    projects: list[str | None] = [None, *spec.read_projects(fields)]
    keys = [
        construct_sentry_key(installation, resource, each, project)
        for project in projects
        for each in (None, action)
    ]
    event = TriggerEvent(
        id=f"sentry:{request_id}",
        summary=summarize_event(data, spec.read_subject(fields)),
        data=fit_event_data(data, spec.item),
    )

    return [
        ReportedEvent(
            event_keys=[key for key in keys if len(key) <= MAX_EVENT_KEY_LENGTH][
                :MAX_EVENT_KEYS
            ],
            event=event,
        )
    ]
