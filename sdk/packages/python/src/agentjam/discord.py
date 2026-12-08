"""Discord: connections to the server a human adds the bot to, and the Gateway that dispatches its events."""

from agentjam._discord import (
    construct_discord_profile,
    discord_connection,
    discord_profile,
    discord_triggers,
)
from agentjam._discord_events import DiscordEventData, DiscordEventName
from agentjam._discord_gateway import (
    DiscordGateway,
    DiscordIntents,
    DiscordMessageData,
    connect_discord_gateway,
)
from agentjam._discord_interactions import DiscordCommandData, DiscordComponentData

__all__ = [
    "DiscordCommandData",
    "DiscordComponentData",
    "DiscordEventData",
    "DiscordEventName",
    "DiscordGateway",
    "DiscordIntents",
    "DiscordMessageData",
    "connect_discord_gateway",
    "construct_discord_profile",
    "discord_connection",
    "discord_profile",
    "discord_triggers",
]
