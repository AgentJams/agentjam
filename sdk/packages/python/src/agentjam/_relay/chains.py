from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from typing import Literal

from agentjam._principals import resolve_chain_principal
from agentjam._protocol import (
    ActionsEnvelope,
    ConnectionReadyEnvelope,
    ConnectionRecheckEnvelope,
    ConnectionRequiredEnvelope,
    CopiedAction,
    DelegatedTask,
    DeliveredEnvelope,
    ProposeEnvelope,
    RecurEnvelope,
    RequireEnvelope,
)
from agentjam._relay.grant_book import HeldWork
from agentjam._relay.sessions import request_key
from agentjam._types import ActionOrigin, ConnectionHolder
from agentjam._utils import create_id


@dataclass(kw_only=True)
class TrackedAction:
    """An action a task waits on, and whether the human took it."""

    kind: Literal["oauth", "credential_form"]
    provider: str
    url: str
    origin: ActionOrigin | None = None
    reason: str | None = None
    status: Literal["pending", "completed"] = "pending"


# Invariant: a link serves its parent's principal, its parent was recorded before it, `actions` holds every action
# the task waits on, its own and those copied from below, and `copies` the actions of the open tasks below it.
@dataclass(eq=False, kw_only=True)
class Link:
    requester: str
    task_id: str
    executor: str
    principal: str
    parent: "Link | None"
    open: bool = True
    actions: list[TrackedAction] = field(default_factory=list)
    copies: list[CopiedAction] = field(default_factory=list)


@dataclass
class Completion:
    """The envelopes an action's completion sends up its chain, and the tasks and schedules it left waiting on nothing."""

    notices: list[DeliveredEnvelope] = field(default_factory=list)
    done: list[ActionOrigin] = field(default_factory=list)


def construct_origin(link: Link) -> ActionOrigin:
    return ActionOrigin(
        requester=link.requester, task_id=link.task_id, executor=link.executor
    )


def is_from(action: TrackedAction | CopiedAction, origin: ActionOrigin | None) -> bool:
    if action.origin is None or origin is None:
        return action.origin is origin

    return (action.origin.requester, action.origin.task_id) == (
        origin.requester,
        origin.task_id,
    )


def is_done(link: Link) -> bool:
    return all(action.status == "completed" for action in link.actions)


def list_awaited(link: Link) -> list[str]:
    return [
        action.provider
        for action in link.actions
        if action.kind == "oauth"
        and action.status == "pending"
        and action.origin is None
    ]


def list_ancestors(link: Link) -> list[Link]:
    ancestors: list[Link] = []
    above = link.parent
    while above is not None:
        ancestors.append(above)
        above = above.parent

    return ancestors


class ChainBook:
    """The chains of tasks delegated through a `MemoryRelay`: the human each task serves, and the actions of each open task.

    Each open task's actions are copied onto every task above it, so the requester at the top learns which accounts to
    connect.
    """

    def __init__(self, humans: Mapping[str, str]) -> None:
        """Creates an empty book.

        Args:
            humans: The email of the human behind each agent, by agent name, whose chains serve that human.
        """
        self._humans = humans
        self._links: dict[str, Link] = {}

    def propose(self, proposal: ProposeEnvelope) -> str:
        """Records a proposal under the parent it names, or as the start of a chain, and returns its principal."""
        key = request_key(proposal.sender, proposal.id)
        parent = proposal.parent
        above = (
            None
            if parent is None
            else self._links.get(request_key(parent.requester, parent.id))
        )
        link = self._links.get(key) or Link(
            requester=proposal.sender,
            task_id=proposal.id,
            executor=proposal.to,
            principal=resolve_chain_principal(
                self._humans.get(proposal.sender), proposal.sender
            )
            if above is None
            else above.principal,
            parent=above,
        )

        self._links[key] = link

        return link.principal

    def recur(self, recur: RecurEnvelope) -> None:
        """Records a schedule's run in its schedule's place in the chain."""
        schedule = self._links.get(request_key(recur.sender, recur.schedule_id))
        key = request_key(recur.sender, recur.task_id)
        if schedule is None or key in self._links:
            return

        self._links[key] = replace(
            schedule,
            task_id=recur.task_id,
            executor=recur.to,
            open=True,
            actions=[],
            copies=[],
        )

    def require(self, required: RequireEnvelope) -> list[ActionsEnvelope]:
        def change(link: Link) -> None:
            link.actions = [
                TrackedAction(
                    kind=action.kind,
                    provider=action.provider,
                    url=action.url,
                    origin=action.origin,
                    reason=action.reason,
                )
                for action in required.actions
            ]

        return self._track(required.to, required.reply_to, change)

    def require_access(
        self, required: ConnectionRequiredEnvelope
    ) -> list[ActionsEnvelope]:
        """Replaces the action for `provider` of a task whose executor lost access it needs."""

        def change(link: Link) -> None:
            kept = [
                action
                for action in link.actions
                if action.origin is not None or action.provider != required.provider
            ]
            link.actions = [
                *kept,
                TrackedAction(
                    kind="oauth",
                    provider=required.provider,
                    url=required.url,
                    reason=required.reason,
                ),
            ]

        return self._track(required.to, required.proposal_id, change)

    def complete(self, ready: ConnectionReadyEnvelope) -> Completion:
        """Completes a task's own action, then the copy of it on each task above, telling each one's requester."""
        link = self._links.get(request_key(ready.to, ready.proposal_id))
        completion = Completion()
        if link is None or not self._settle(link, ready.provider, None):
            return completion

        origin = construct_origin(link)
        completion.notices.extend(self._mirror(link))
        if is_done(link):
            completion.done.append(origin)

        for ancestor in list_ancestors(link):
            if not self._settle(ancestor, ready.provider, origin):
                continue

            completion.notices.append(self._forward(ancestor, ready.provider, origin))
            if is_done(ancestor):
                completion.done.append(construct_origin(ancestor))

        return completion

    def list_open_children(self, requester: str, id: str) -> list[DelegatedTask]:
        """Lists the open tasks that the task `id` of `requester` delegated."""
        parent = self._links.get(request_key(requester, id))
        if parent is None:
            return []

        return [
            DelegatedTask(to=link.executor, id=link.task_id)
            for link in self._links.values()
            if link.parent is parent and link.open
        ]

    def find_work(self, executor: str, holder: ConnectionHolder) -> HeldWork | None:
        """Finds the human the task or schedule `holder` serves through `executor`, and the providers whose own action it waits on."""
        link = self._links.get(request_key(holder.requester, holder.id))
        if link is None or link.executor != executor:
            return None

        return HeldWork(principal=link.principal, awaiting=list_awaited(link))

    def recheck(
        self, ready: ConnectionReadyEnvelope
    ) -> list[ConnectionRecheckEnvelope]:
        """Asks the executor of a task whose action for a provider completed to recheck its human's other open work still awaiting that provider."""
        completed = self._links.get(request_key(ready.to, ready.proposal_id))
        if completed is None:
            return []

        return [
            ConnectionRecheckEnvelope(
                id=create_id(),
                sender=link.requester,
                to=ready.sender,
                proposal_id=link.task_id,
                principal=link.principal,
                provider=ready.provider,
            )
            for link in self._links.values()
            if link is not completed
            and link.open
            and link.executor == ready.sender
            and link.principal == completed.principal
            and ready.provider in list_awaited(link)
        ]

    def end(self, requester: str, id: str) -> list[ActionsEnvelope]:
        def change(link: Link) -> None:
            link.open = False

        return self._track(requester, id, change)

    def _track(
        self, requester: str, id: str, change: Callable[[Link], None]
    ) -> list[ActionsEnvelope]:
        link = self._links.get(request_key(requester, id))
        if link is None:
            return []

        change(link)

        return self._mirror(link)

    def _settle(self, link: Link, provider: str, origin: ActionOrigin | None) -> bool:
        """Completes the pending action for `provider` from `origin`, or the task's own one, and reports whether there was one."""
        action = next(
            (
                candidate
                for candidate in link.actions
                if candidate.provider == provider
                and candidate.status == "pending"
                and is_from(candidate, origin)
            ),
            None,
        )
        if action is not None:
            action.status = "completed"

        return action is not None

    def _forward(
        self, ancestor: Link, provider: str, origin: ActionOrigin
    ) -> ConnectionReadyEnvelope:
        return ConnectionReadyEnvelope(
            id=create_id(),
            sender=ancestor.executor,
            to=ancestor.requester,
            proposal_id=ancestor.task_id,
            provider=provider,
            origin=origin,
        )

    def _mirror(self, link: Link) -> list[ActionsEnvelope]:
        """Replaces the copies of a task's own actions on each task above it, returning the `task.actions` notice for each."""
        own = [action for action in link.actions if action.origin is None]
        if not own:
            return []

        origin = construct_origin(link)
        copied = [
            CopiedAction(
                kind=action.kind,
                provider=action.provider,
                url=action.url,
                status=action.status,
                origin=origin,
                reason=action.reason,
            )
            for action in own
        ]

        notices: list[ActionsEnvelope] = []
        for ancestor in list_ancestors(link):
            kept = [copy for copy in ancestor.copies if not is_from(copy, origin)]
            ancestor.copies = [*kept, *(copied if link.open else [])]
            notices.append(
                ActionsEnvelope(
                    id=create_id(),
                    sender=ancestor.executor,
                    to=ancestor.requester,
                    task_id=ancestor.task_id,
                    actions=ancestor.copies,
                )
            )

        return notices
