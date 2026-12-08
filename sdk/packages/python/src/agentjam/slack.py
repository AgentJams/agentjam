"""Slack: workspace connections, plus triggers and the source for Slack's events and interactions."""

from agentjam._slack import (
    SlackScopes,
    slack_connection,
    slack_events,
    slack_profile,
    slack_triggers,
)
from agentjam._slack_events import SlackEvent, SlackEventData, SlackEventName
from agentjam._slack_interactions import SlackInteractionData, SlackInteractionType

__all__ = [
    "SlackEvent",
    "SlackEventData",
    "SlackEventName",
    "SlackInteractionData",
    "SlackInteractionType",
    "SlackScopes",
    "slack_connection",
    "slack_events",
    "slack_profile",
    "slack_triggers",
]
