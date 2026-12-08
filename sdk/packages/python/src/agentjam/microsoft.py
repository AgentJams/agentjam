"""Microsoft: connections to a human's Microsoft account, plus triggers for their Microsoft 365 activity."""

from agentjam._microsoft import (
    MicrosoftCalendarEventData,
    MicrosoftDateTime,
    MicrosoftEmailData,
    MicrosoftFileData,
    construct_microsoft_profile,
    microsoft_connection,
    microsoft_profile,
    microsoft_triggers,
)

__all__ = [
    "MicrosoftCalendarEventData",
    "MicrosoftDateTime",
    "MicrosoftEmailData",
    "MicrosoftFileData",
    "construct_microsoft_profile",
    "microsoft_connection",
    "microsoft_profile",
    "microsoft_triggers",
]
