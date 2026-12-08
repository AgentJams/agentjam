from agentjam._types import Verdict


def accept() -> Verdict:
    """Accepts a proposed task. Return it from a skill's `consider` or from `on_proposal`.

    To refuse from a check in a service that `perform` runs too, raise `AgentDeclinedError` there instead of
    returning `reject()`.

    Returns:
        A verdict accepting the task.
    """
    return Verdict(accepted=True)


def reject(reason: str) -> Verdict:
    """Declines a proposed task, telling the requester why. Return it from a skill's `consider` or from `on_proposal`.

    To refuse from a check in a service that `perform` runs too, raise `AgentDeclinedError` there instead.

    Args:
        reason: Why the task was declined, shown to the requester.
    Returns:
        A verdict rejecting the task.
    """
    return Verdict(accepted=False, reason=reason)
