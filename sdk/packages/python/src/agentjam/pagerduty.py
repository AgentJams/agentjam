"""PagerDuty: account connections through a PagerDuty app's scoped OAuth, and incident triggers."""

from typing import Unpack

from agentjam._connections import OAuthConnection
from agentjam._pagerduty_incidents import (
    PAGERDUTY_INCIDENT_EVENTS,
    PagerDutyIncidentData,
    PagerDutyIncidentEvent,
    pagerduty_triggers,
    pagerduty_webhooks,
)
from agentjam._presets import OAuthPlatform, OAuthPresetOptions, construct_oauth_preset
from agentjam._providers import OAuthEndpoints, construct_standard_profile

pagerduty_profile = construct_standard_profile(
    OAuthEndpoints(
        authorize="https://identity.pagerduty.com/oauth/authorize",
        token="https://identity.pagerduty.com/oauth/token",
    )
)
"""How to run PagerDuty's OAuth flow, which follows the standard."""

PAGERDUTY_ICON = '<svg viewBox="0 0 24 24"><path fill="#06AC38" d="M16.965 1.18C15.085.164 13.769 0 10.683 0H3.73v14.55h6.926c2.743 0 4.8-.164 6.61-1.37 1.975-1.303 3.004-3.484 3.004-6.007 0-2.716-1.262-4.896-3.305-5.994zm-5.5 10.326h-4.21V3.113l3.977-.027c3.62-.028 5.43 1.234 5.43 4.128 0 3.113-2.248 4.292-5.197 4.292zM3.73 17.61h3.525V24H3.73Z"/></svg>'

PAGERDUTY = OAuthPlatform(
    provider="pagerduty",
    profile=pagerduty_profile,
    prefix="PAGERDUTY",
    label="PagerDuty",
    icon=PAGERDUTY_ICON,
)


def pagerduty_connection(
    *, scopes: list[str], **options: Unpack[OAuthPresetOptions]
) -> OAuthConnection:
    """Connects a skill to a human's PagerDuty account through a PagerDuty app's scoped OAuth.

    `pagerduty_triggers()` needs the `webhook_subscriptions.read` and `webhook_subscriptions.write` scopes. The client
    settings left out are read from `PAGERDUTY_CLIENT_ID`, `PAGERDUTY_CLIENT_SECRET` and `PAGERDUTY_REDIRECT_URI`.

    Args:
        scopes: The scopes to request, such as `incidents.read`.
        **options: The client settings that override the environment's.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If a client setting is neither passed nor set in the environment.
    """
    return construct_oauth_preset(PAGERDUTY, scopes, options)


__all__ = [
    "PAGERDUTY_INCIDENT_EVENTS",
    "PagerDutyIncidentData",
    "PagerDutyIncidentEvent",
    "pagerduty_connection",
    "pagerduty_profile",
    "pagerduty_triggers",
    "pagerduty_webhooks",
]
