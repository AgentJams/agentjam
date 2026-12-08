def resolve_chain_principal(principal: str | None, sender: str) -> str:
    """Returns the human a proposal's chain serves, or its proposer as a guest when no human is known.

    Args:
        principal: The human's email or guest principal, when known.
        sender: The agent that proposed the task.

    Returns:
        `principal`, or `guest:<sender>` without one.
    """
    return f"guest:{sender}" if principal is None else principal
