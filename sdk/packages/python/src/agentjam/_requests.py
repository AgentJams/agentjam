import asyncio
import math
from collections.abc import Awaitable, Callable, Set
from dataclasses import dataclass
from typing import TypeVar

from agentjam._errors import (
    AgentJamError,
    AgentNotFoundError,
    MessageFailedError,
    MessagesNotAcceptedError,
    TimeoutError,
)
from agentjam._protocol import AddressedDraft, ErrorEnvelope, Reply, ReplyFailure
from agentjam._signals import Signal
from agentjam._utils import spawn

T = TypeVar("T")

CANCELED_REQUEST = "The request was canceled before its response arrived"


def describe_failure(error: Exception) -> ReplyFailure | None:
    """Names the failure an error reply carries for `error`, if its requester can tell it apart."""
    match error:
        case MessagesNotAcceptedError(agent=agent):
            return ReplyFailure(code="messages_not_accepted", agent=agent)

        case AgentNotFoundError(agent=agent):
            return ReplyFailure(code="agent_not_found", agent=agent)

        case _:
            return None


def construct_reply_error(reply: ErrorEnvelope) -> AgentJamError:
    match reply.failure:
        case ReplyFailure(code="messages_not_accepted", agent=agent):
            return MessagesNotAcceptedError(agent)

        case ReplyFailure(code="agent_not_found", agent=agent):
            return AgentNotFoundError(agent)

        case _:
            return MessageFailedError(reply.sender, reply.error)


@dataclass(frozen=True)
class Pending:
    to: str
    settle: Callable[[Reply], None]
    fail: Callable[[BaseException], None]


class PendingRequests:
    """Correlates outgoing requests with their replies, enforcing timeouts and abort signals."""

    def __init__(self) -> None:
        self._pending: dict[str, Pending] = {}

    def track(
        self,
        request_id: str,
        to: str,
        *,
        timeout: float,
        signal: Signal | None,
        adopt: Callable[[Reply], T],
    ) -> asyncio.Future[T]:
        """Returns a future of the reply to `request_id`, mapped synchronously on arrival with `adopt`."""
        if request_id in self._pending:
            raise AgentJamError(
                f'A request with idempotency key "{request_id}" is already pending'
            )

        loop = asyncio.get_running_loop()
        response: asyncio.Future[T] = loop.create_future()
        stop_listening: Callable[[], None] | None = None

        def finish() -> None:
            if timer is not None:
                timer.cancel()

            if stop_listening is not None:
                stop_listening()

            self._pending.pop(request_id, None)

        def fail(error: BaseException) -> None:
            finish()
            if not response.done():
                response.set_exception(error)

        def settle(reply: Reply) -> None:
            finish()
            try:
                response.set_result(adopt(reply))
            except Exception as error:
                response.set_exception(error)

        def expire() -> None:
            fail(TimeoutError(f"{to} did not respond within {timeout:g}s"))

        timer = loop.call_later(timeout, expire) if math.isfinite(timeout) else None
        self._pending[request_id] = Pending(to, settle, fail)
        if signal is not None:
            stop_listening = signal.on_abort(fail)

        return response

    def settle(self, reply: Reply) -> bool:
        """Settles the request `reply` answers. Returns False if nothing from its sender awaits it."""
        pending = self._pending.get(reply.reply_to)
        if pending is None or pending.to != reply.sender:
            return False

        pending.settle(reply)

        return True

    def fail(self, request_id: str, error: BaseException) -> None:
        if pending := self._pending.get(request_id):
            pending.fail(error)

    def fail_all(self, error: BaseException) -> None:
        for pending in list(self._pending.values()):
            pending.fail(error)

    def fail_to(
        self, agent: str, error: BaseException, ids: Set[str] | None = None
    ) -> None:
        """Fails every request awaiting a reply from `agent`, or only those among `ids`."""
        for request_id, pending in list(self._pending.items()):
            if pending.to == agent and (ids is None or request_id in ids):
                pending.fail(error)


class Requester(PendingRequests):
    """Sends requests and awaits their responses, where cancelling the awaiting caller drops the request."""

    def __init__(
        self, post: Callable[[AddressedDraft], Awaitable[None]], timeout: float
    ) -> None:
        super().__init__()
        self._post = post
        self._timeout = timeout

    def start(
        self,
        draft: AddressedDraft,
        adopt: Callable[[Reply], T],
        *,
        timeout: float | None = None,
        signal: Signal | None = None,
    ) -> asyncio.Future[T]:
        """Sends `draft` and returns a future of its response mapped with `adopt`, which an error envelope fails instead."""

        def adopt_answer(reply: Reply) -> T:
            if isinstance(reply, ErrorEnvelope):
                raise construct_reply_error(reply)

            return adopt(reply)

        response = self.track(
            draft.id,
            draft.to,
            timeout=self._timeout if timeout is None else timeout,
            signal=signal,
            adopt=adopt_answer,
        )

        spawn(self._send(draft))

        return response

    async def wait(
        self,
        request_id: str,
        response: asyncio.Future[T],
        abandon: Callable[[T], None] | None = None,
    ) -> T:
        """Awaits a response, dropping the request if the caller is cancelled first, or passing a response it missed to `abandon`."""
        try:
            return await asyncio.shield(response)
        except asyncio.CancelledError:
            self.fail(request_id, AgentJamError(CANCELED_REQUEST))
            settled = response.done() and not response.cancelled()
            if settled and response.exception() is None and abandon is not None:
                abandon(response.result())

            raise

    async def request(
        self,
        draft: AddressedDraft,
        adopt: Callable[[Reply], T],
        *,
        timeout: float | None = None,
        signal: Signal | None = None,
    ) -> T:
        response = self.start(draft, adopt, timeout=timeout, signal=signal)

        return await self.wait(draft.id, response)

    async def _send(self, draft: AddressedDraft) -> None:
        try:
            await self._post(draft)
        except Exception as error:
            self.fail(draft.id, error)
