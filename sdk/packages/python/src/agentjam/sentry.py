"""Sentry: organization connections, plus triggers for new errors and for your integration's webhooks."""

from agentjam._sentry import (
    SentryErrorData,
    sentry_connection,
    sentry_profile,
    sentry_triggers,
    sentry_webhooks,
)
from agentjam._sentry_api import SentryRegion
from agentjam._sentry_events import SentryEventData, SentryResourceName

__all__ = [
    "SentryErrorData",
    "SentryEventData",
    "SentryRegion",
    "SentryResourceName",
    "sentry_connection",
    "sentry_profile",
    "sentry_triggers",
    "sentry_webhooks",
]
