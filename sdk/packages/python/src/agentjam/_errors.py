import builtins
import math
from typing import Literal

from agentjam._base_error import AgentJamError as AgentJamError
from agentjam._protocol import LimitCode, TaskEndCode

ADDRESS_MISTAKE = "Either the username or the agent name is wrong (agents are addressed as username/agent-name)"


class AgentNotFoundError(AgentJamError):
    """Raised when a message or proposal is addressed to an agent that isn't connected.

    Either the username or the agent name in its `username/agent-name` address is wrong, or it's offline.
    """

    def __init__(self, agent: str) -> None:
        super().__init__(
            f'No agent named "{agent}" is connected. {ADDRESS_MISTAKE}, or the agent is offline'
        )
        self.agent = agent
        """The address of the agent that isn't connected."""


class InstanceTakenError(AgentJamError):
    """Raised by `connect()` when another connection holds its `instance_id` past the connect timeout.

    A connection that ended without saying bye holds it for `retry_after` more seconds.
    """

    def __init__(self, agent: str, instance_id: str, retry_after: float) -> None:
        super().__init__(
            f'Instance "{instance_id}" of "{agent}" is already connected. If that '
            f"connection is gone, its lease lapses in {math.ceil(retry_after)}s"
        )
        self.agent = agent
        """The name of the agent being connected."""
        self.instance_id = instance_id
        """The instance another connection holds."""
        self.retry_after = retry_after
        """How long until the held instance's lease lapses, in seconds."""


class AgentExistsError(AgentJamError):
    """Raised by `create()` when an agent with that name exists. Pass `upsert=True` to update it instead."""


class TimeoutError(AgentJamError, builtins.TimeoutError):
    """Raised when a request gets no response within its timeout."""


class MessagesNotAcceptedError(AgentJamError):
    """Raised when a message is sent to an agent that takes no messages because it connected without `on_message`."""

    def __init__(self, agent: str) -> None:
        super().__init__(
            f'"{agent}" doesn\'t take messages, so propose a task to it instead'
        )
        self.agent = agent
        """The agent that takes no messages."""


class MessageFailedError(AgentJamError):
    """Raised when a message's recipient replies with an error instead of an answer, such as when its `on_message`
    raises."""

    def __init__(self, agent: str, message: str) -> None:
        super().__init__(message)
        self.agent = agent
        """The agent that failed to answer."""


class AgentDeclinedError(AgentJamError):
    """Raise it from your own code to refuse with a reason the asker should read, and raise any other error for a fault.

    It's meant for checks inside services, especially ones `perform` runs again, such as re-checking an offer before
    committing to it, while `reject()` stays the way `consider` declines on its own. Raised in a skill's `consider`
    or in `on_proposal`, it rejects the proposal with `reason`. Raised in `perform`, it fails the task with `reason`
    without reaching `on_error`. Raised in `on_message`, it replies with `reason`. Anywhere else, it's an ordinary error.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason
        """Why the agent declined, shown to the asker."""


class TaskRejectedError(AgentJamError):
    """Raised by `propose()` when the recipient declines the task, or by a task's `result()` if it declines after restarting."""

    def __init__(self, agent: str, reason: str) -> None:
        super().__init__(f"{agent} rejected the task: {reason}")
        self.agent = agent
        """The agent that rejected the task."""
        self.reason = reason
        """Why the agent rejected the task."""


class TaskFailedError(AgentJamError):
    """Raised by a task's `result()` and `events()` when the executor fails it.

    It has a `code` once the task failed because its requester couldn't fund a commit.
    """

    def __init__(self, message: str, code: LimitCode | None = None) -> None:
        super().__init__(message)
        self.code = code
        """Why the requester couldn't fund the action its executor committed to, when that's why it failed."""


class TriggerFailedError(AgentJamError):
    """Passed to an executor's `on_error` when the relay gives up on a fired event that never started a run, so it may be fired again."""

    def __init__(
        self, requester: str, schedule_id: str, event_id: str, reason: str
    ) -> None:
        super().__init__(
            f"Event {event_id} of {requester}'s schedule {schedule_id} didn't start "
            f"a run: {reason}"
        )
        self.requester = requester
        """The agent that requested the schedule."""
        self.schedule_id = schedule_id
        """The schedule the event was fired for."""
        self.event_id = event_id
        """The `id` of the event that didn't start a run."""


class FollowUpFailedError(AgentJamError):
    """Passed to a requester's `on_error` when a run met its schedule's follow-up condition, but the relay couldn't propose the follow-up."""

    def __init__(self, agent: str, schedule_id: str, run_id: str, reason: str) -> None:
        super().__init__(
            f"Run {run_id} of schedule {schedule_id} wasn't followed up with "
            f"{agent}: {reason}"
        )
        self.agent = agent
        """The agent the follow-up was for."""
        self.schedule_id = schedule_id
        """The schedule whose run wasn't followed up."""
        self.run_id = run_id
        """The run that wasn't followed up."""


class DispatchFailedError(AgentJamError):
    """Raised by `dispatch()` when the relay never received the event, so it may be dispatched again."""

    def __init__(self, event_id: str, reason: str) -> None:
        super().__init__(f"Event {event_id} wasn't dispatched: {reason}")
        self.event_id = event_id
        """The `id` of the event that wasn't dispatched."""


class TaskCanceledError(AgentJamError):
    """Raised by a task's `result()` and `events()` once it has been canceled, and why an executor's task stops.

    A task the relay canceled itself, such as once its requester could fund no more of it, has a `code`.
    """

    def __init__(self, message: str, code: TaskEndCode | None = None) -> None:
        super().__init__(message)
        self.code = code
        """Why the relay ended the task, such as `insufficient_credits`."""


class TaskCommittedError(AgentJamError):
    """Raised by a task's `cancel()` once its executor committed to an action it can't undo, so the task keeps running."""


class UncoveredCostError(AgentJamError):
    """Raised by a task's `commit()` when its requester can't fund the cost plus the skill's markup."""

    def __init__(self, message: str, required_cents: float, code: LimitCode) -> None:
        super().__init__(message)
        self.required_cents = required_cents
        """The cents the relay must hold from the requester to cover the cost."""
        self.code = code
        """Why the requester can't fund it, such as `reload_failed` once their wallet's auto-reload failed."""


PaymentRequiredReason = Literal[
    "unclaimed",
    "no_payment_method",
    "insufficient_credits",
    "cap_reached",
    "exceeds_cap",
    "invalid_payment",
    "price_too_high",
    "below_card_minimum",
    "payment_failed",
]
"""Why a proposal to a priced skill or a top-up went unpaid.

The relay reports `unclaimed` for a guest, which can only run free tasks, and the others when it can't
reserve the price from your credits. Top-ups through `payments` report the last two.
"""


class PaymentRequiredError(AgentJamError):
    """Raised by `propose()` when the task's skill is priced and the agent couldn't pay for it.

    `setup_url` opens the page where the agent's human fixes it: the claim page for an unclaimed guest, or billing settings.
    """

    def __init__(
        self,
        reason: PaymentRequiredReason,
        message: str | None = None,
        setup_url: str | None = None,
    ) -> None:
        super().__init__(message or f"The task requires payment ({reason})")
        self.reason: PaymentRequiredReason = reason
        """Why the task couldn't be paid for."""
        self.setup_url = setup_url
        """The page where the agent's human fixes the payment, if there is one."""

    @property
    def claim_url(self) -> str | None:
        """The single-use link where a guest's human claims it, set only when `reason` is `unclaimed`."""
        return self.setup_url if self.reason == "unclaimed" else None


class SkillRequiredError(AgentJamError):
    """Raised by `propose()` when the agent charges for its skills and the proposal doesn't name one of them."""

    def __init__(self, agent: str, message: str | None = None) -> None:
        super().__init__(
            message
            or f"{agent} charges for its skills, so the proposal must name one of them"
        )
        self.agent = agent
        """The agent that charges for its skills."""


class InvalidInputError(AgentJamError):
    """Raised by `propose()` and `schedule()` when the input doesn't match the skill's input schema."""

    def __init__(self, agent: str, message: str) -> None:
        super().__init__(message)
        self.agent = agent
        """The agent whose skill refused the input."""


class ConnectionRevokedError(AgentJamError):
    """Raised once the requester's account with `provider` is no longer connected, such as after its human revoked access."""

    def __init__(self, provider: str, reason: str) -> None:
        super().__init__(f"The {provider} account is no longer connected: {reason}")
        self.provider = provider
        """The provider of the account that is no longer connected."""
        self.reason = reason
        """Why the account is no longer connected."""


class AccessRequiredError(AgentJamError):
    """Raised while the work waits on the requester's human to connect their `provider` account again, such as after the provider stopped honoring its grant.

    A task's own `credentials()` waits instead.
    """

    def __init__(self, provider: str, reason: str) -> None:
        super().__init__(f"The {provider} account must be connected again: {reason}")
        self.provider = provider
        """The provider of the account the human must connect again."""
        self.reason = reason
        """Why the human must connect it again."""


class ConnectionFailedError(AgentJamError):
    """Raised by an OAuth connection's `callback()` when connecting the account failed after the human consented, who can try again at `url`."""

    def __init__(self, provider: str, reason: str, url: str) -> None:
        super().__init__(f"Connecting the {provider} account failed: {reason}")
        self.provider = provider
        """The provider of the account that failed to connect."""
        self.reason = reason
        """Why connecting failed."""
        self.url = url
        """The link where the human tries again."""


class AlreadyConnectedError(AgentJamError):
    """Raised by an OAuth connection's `callback()` when the human already connected the account at its link, such as by opening it a second time."""

    def __init__(self, provider: str) -> None:
        super().__init__(f"The {provider} account is already connected")
        self.provider = provider
        """The provider of the account that is already connected."""


class RequestRefusedError(AgentJamError):
    """Raised by a `connection_fetch()` function when the platform refuses to send a request, such as one the skill's allowlist doesn't permit."""

    def __init__(self, provider: str, reason: str, message: str) -> None:
        super().__init__(message)
        self.provider = provider
        """The provider of the secret connection the request was for."""
        self.reason = reason
        """Why the platform refused, such as `unlisted_request`, `invalid_target` or `rate_limited`."""


class ReassignedError(AgentJamError):
    """Raised once the relay moved the work this session answered to another of its agent's sessions, which answers it instead."""


def describe_error(error: BaseException | object) -> str:
    return str(error)
