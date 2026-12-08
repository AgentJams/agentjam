from collections.abc import Sequence

from agentjam._errors import AgentJamError
from agentjam._types import (
    ConnectionCard,
    ConnectionOptionCard,
    Period,
    SkillCard,
    SkillSubscription,
)
from agentjam._vaults.vault import covers_scopes


def construct_subscription_id(task_id: str) -> str:
    """Returns the id of the schedule the subscription that the completed task `task_id` starts runs as."""
    return f"{task_id}:subscription"


def is_expiry(period: Period) -> bool:
    return 1 <= period.count <= 365


def covers_provider(
    offered: ConnectionCard | ConnectionOptionCard,
    needed: ConnectionCard | ConnectionOptionCard,
) -> bool:
    """Whether `offered` is for `needed`'s provider with every scope it needs, counting no implied scopes, as the network does."""
    return offered.provider == needed.provider and covers_scopes(
        offered.scopes, needed.scopes, {}
    )


def covers_options(
    offered: Sequence[ConnectionOptionCard] | None,
    needed: Sequence[ConnectionOptionCard] | None,
) -> bool:
    """Whether each option a task may be pinned to through `offered` is one `needed` takes."""
    return all(
        any(covers_provider(option, wanted) for wanted in needed or [])
        for option in offered or []
    )


def serves_connection(offered: ConnectionCard, needed: ConnectionCard) -> bool:
    return (
        (offered.kind or "oauth") == (needed.kind or "oauth")
        and covers_provider(offered, needed)
        and covers_options(offered.options, needed.options)
    )


def describe_problem(
    card: SkillCard, subscribes: SkillSubscription, skills: Sequence[SkillCard]
) -> str | None:
    name, skill, trigger = card.name, subscribes.skill, subscribes.trigger
    if skill == name:
        return f'The "{name}" skill can\'t subscribe its requesters to a trigger of its own'

    subscribed = f'The "{name}" skill subscribes to the "{skill}" skill'
    target = next((each for each in skills if each.name == skill), None)
    if target is None:
        return f"{subscribed}, which the agent doesn't have"

    if not any(each.name == trigger for each in target.triggers or []):
        return f'The "{name}" skill subscribes to the "{trigger}" trigger, which the "{skill}" skill doesn\'t declare'

    offered = card.connections or []
    if not all(
        any(serves_connection(each, needed) for each in offered)
        for needed in target.connections or []
    ):
        return f'{subscribed}, so it must declare every connection the "{skill}" skill needs'

    if not is_expiry(subscribes.expires_after):
        return f'The "{name}" skill\'s subscription must expire after a whole number from 1 to 365 days, weeks or months'

    return None


def assert_subscriptions(skills: Sequence[SkillCard]) -> None:
    """Checks that each skill's `subscribes` names a trigger of another of the agent's skills, whose every connection
    it declares too with at least the same scopes, and expires after 1 to 365 days, weeks or months, as the network
    requires.

    Raises:
        AgentJamError: If a skill's `subscribes` breaks one of those rules.
    """
    for card in skills:
        if card.subscribes is None:
            continue

        if problem := describe_problem(card, card.subscribes, skills):
            raise AgentJamError(problem)
