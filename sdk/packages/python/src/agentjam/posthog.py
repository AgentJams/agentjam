"""PostHog: organization connections through a personal API key."""

from collections.abc import Mapping, Sequence
from typing import Literal, get_args

from agentjam._presets import SecretPlatform, construct_secret_preset
from agentjam._types import AllowedRequest, SecretConnection

PostHogField = Literal["baseUrl", "apiKey"]

POSTHOG = SecretPlatform(provider="posthog", fields=get_args(PostHogField))


def posthog_connection(
    *,
    allow: Sequence[AllowedRequest] | None = None,
    descriptions: Mapping[PostHogField, str] | None = None,
) -> SecretConnection:
    """Connects a skill to a PostHog organization with a personal API key.

    The human enters it in the platform's form, and tasks reach PostHog through `connection_fetch()`.

    Args:
        allow: The only requests the skill may send with the credential. Defaults to any request under the base URL.
        descriptions: What the human should enter, by field name among `baseUrl` and `apiKey`, replacing the defaults.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
    """
    return construct_secret_preset(POSTHOG, allow, descriptions)


__all__ = ["PostHogField", "posthog_connection"]
