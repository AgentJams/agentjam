import asyncio
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any, Literal

from agentjam._agent_access import AccessBroker
from agentjam._agent_delegations import Delegations
from agentjam._agent_options import OnProposal
from agentjam._agent_support import (
    Judgment,
    ParsedProposal,
    Preparation,
    VerdictEnvelope,
    assert_accepted,
    is_schedule,
    list_actions,
    resolve_principal,
    to_proposal,
    warn_revoking,
)
from agentjam._attachments import receive_attachments
from agentjam._connections import ConnectionGrant
from agentjam._downloads import FileReceiver
from agentjam._errors import AgentDeclinedError, describe_error
from agentjam._inputs import (
    ParsedValue,
    ValueProblem,
    parse_trigger_value,
    parse_value,
)
from agentjam._protocol import (
    AcceptEnvelope,
    ErrorEnvelope,
    ParentRef,
    ProposeEnvelope,
    RejectEnvelope,
    Reply,
    RequireEnvelope,
    TaskRef,
)
from agentjam._requests import Requester
from agentjam._screening import ProposalScreen, screen_proposal
from agentjam._tasks.incoming import ParsedInput
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._types import (
    ActionOrigin,
    Attachment,
    Delegate,
    DelegatePicker,
    JsonObject,
    Proposal,
    SkillContext,
    SkillHandler,
    Verdict,
)
from agentjam._utils import create_id, resolve_value
from agentjam._verdicts import accept, reject

if TYPE_CHECKING:
    from agentjam._agent import Agent


def construct_refusal(proposal: ProposeEnvelope, problem: ValueProblem) -> Judgment:
    rejection = RejectEnvelope(
        id=create_id(), to=proposal.sender, reply_to=proposal.id, reason=problem.problem
    )

    return Judgment(rejection)


class ProposalJudge:
    """Decides on the proposals an agent receives, asking the agents its skills delegate to for what they need first."""

    def __init__(
        self,
        agent: "Agent",
        skills: Sequence[SkillHandler[Any, Any, Any]],
        *,
        context: SkillContext[Any],
        on_proposal: OnProposal | None,
        screen: ProposalScreen | None,
        access: AccessBroker,
        delegations: Delegations,
        requests: Requester,
        files: FileReceiver,
    ) -> None:
        self._agent = agent
        self._files = files
        self._inputs = {
            skill.name: skill.input for skill in skills if skill.input is not None
        }
        self._delegates: dict[str, list[Delegate] | DelegatePicker] = {
            skill.name: skill.delegates
            for skill in skills
            if skill.delegates is not None
        }
        self._considers = {
            skill.name: skill.consider for skill in skills if skill.consider is not None
        }
        self._configs = {
            (skill.name, name): trigger.config
            for skill in skills
            for name, trigger in (skill.triggers or {}).items()
            if trigger.config is not None and not isinstance(trigger.config, dict)
        }
        self._events = {
            (skill.name, name): trigger.event
            for skill in skills
            for name, trigger in (skill.triggers or {}).items()
            if trigger.event is not None
        }
        self._context = context
        self._on_proposal = on_proposal
        self._screen = screen
        self._access = access
        self._delegations = delegations
        self._requests = requests

    def list_delegates(self, skill: str | None) -> list[Delegate]:
        """Lists the agents and skills a skill hands work off to, leaving out ones a function picks per proposal."""
        delegates = None if skill is None else self._delegates.get(skill)

        return delegates if isinstance(delegates, list) else []

    def parse_input(
        self, skill: str | None, input: JsonObject | None
    ) -> ParsedValue | ValueProblem | None:
        """Parses a task's input with its skill's input schema, if this process handles the skill and it has one."""
        schema = None if skill is None else self._inputs.get(skill)
        if skill is None or schema is None:
            return None

        return parse_value(skill, "input", schema, input)

    def parse_config(
        self, proposal: ProposeEnvelope
    ) -> ParsedValue | ValueProblem | None:
        """Parses a schedule's config with its trigger's config schema, if this process handles the skill and it has one."""
        trigger, skill = proposal.trigger, proposal.skill
        schema = (
            None if trigger is None else self._configs.get((skill or "", trigger.name))
        )
        if trigger is None or schema is None:
            return None

        return parse_trigger_value(trigger.name, "config", schema, trigger.config)

    def parse_event(
        self, skill: str | None, trigger: str, data: JsonObject | None
    ) -> ParsedValue | ValueProblem | None:
        """Parses a run's event data with its trigger's event schema, if this process handles the skill and it has one."""
        schema = self._events.get((skill or "", trigger))
        if schema is None:
            return None

        return parse_trigger_value(trigger, "event", schema, data)

    async def judge(self, proposal: ProposeEnvelope) -> Judgment:
        """Decides how to answer a proposal, answering with an error envelope once deciding fails."""
        try:
            parsed = (
                None
                if proposal.prepare
                else self.parse_input(proposal.skill, proposal.input)
            )
            config = None if proposal.prepare else self.parse_config(proposal)
            if isinstance(parsed, ValueProblem):
                return construct_refusal(proposal, parsed)

            if isinstance(config, ValueProblem):
                return construct_refusal(proposal, config)

            origin = TaskRef(requester=proposal.sender, task_id=proposal.id)
            attachments = receive_attachments(proposal.attachments, self._files, origin)
            verdict, preparations = await self._construct_verdict(
                proposal, attachments, ParsedProposal(parsed, config)
            )

            return Judgment(
                verdict,
                attachments,
                None if parsed is None else ParsedInput(parsed.value),
                preparations,
            )
        except Exception as error:
            return Judgment(
                ErrorEnvelope(
                    id=create_id(),
                    to=proposal.sender,
                    reply_to=proposal.id,
                    error=describe_error(error),
                )
            )

    async def prepare_each(
        self, delegates: Sequence[Delegate], parent: ParentRef
    ) -> list[Preparation]:
        """Sends each delegate a preparation under `parent`, reporting the ones that can't prepare to `on_error`."""
        prepared = await asyncio.gather(
            *(self._prepare_or_report(delegate, parent) for delegate in delegates)
        )

        return [preparation for preparation in prepared if preparation is not None]

    async def _construct_verdict(
        self,
        proposal: ProposeEnvelope,
        attachments: list[Attachment],
        parsed: ParsedProposal,
    ) -> tuple[VerdictEnvelope, list[OutgoingTask]]:
        incoming = to_proposal(proposal, attachments, self._files, parsed)
        verdict = accept() if proposal.prepare else await self._decide(incoming)

        if not verdict.accepted:
            reason = (
                verdict.reason
                if verdict.reason is not None
                else f"{self._agent.name} declined the task"
            )

            rejection = RejectEnvelope(
                id=create_id(), to=proposal.sender, reply_to=proposal.id, reason=reason
            )

            return rejection, []

        if proposal.prepare:
            warn_revoking(
                self._agent.name,
                proposal,
                self._access.list_skill_sources(proposal.skill),
            )

        # WARNING: a proposal without a principal leaves each requester with its own grants.
        grant = ConnectionGrant(
            requester=proposal.sender,
            id=proposal.id,
            principal=resolve_principal(proposal.principal, proposal.sender),
        )

        own, prepared = await asyncio.gather(
            self._access.list_actions(proposal.skill, grant, proposal.input),
            self._prepare_delegates(proposal, incoming),
        )

        copies = [action for preparation in prepared for action in preparation.actions]
        actions = [*own, *copies]
        preparations = [preparation.task for preparation in prepared]
        if actions:
            requirement = RequireEnvelope(
                id=create_id(),
                to=proposal.sender,
                reply_to=proposal.id,
                actions=actions,
            )

            return requirement, preparations

        acceptance = AcceptEnvelope(
            id=create_id(), to=proposal.sender, reply_to=proposal.id
        )

        return acceptance, preparations

    async def _prepare_delegates(
        self, proposal: ProposeEnvelope, incoming: Proposal
    ) -> list[Preparation]:
        """Asks each agent the proposal's skill delegates to for the actions it needs ahead of the proposal's work."""
        delegates = await self._pick_delegates(proposal, incoming)
        kind: Literal["task", "schedule"] = (
            "schedule" if is_schedule(proposal) else "task"
        )

        return await self.prepare_each(
            delegates, ParentRef(kind=kind, requester=proposal.sender, id=proposal.id)
        )

    async def _pick_delegates(
        self, proposal: ProposeEnvelope, incoming: Proposal
    ) -> list[Delegate]:
        """Lists the delegates of the proposal's skill, leaving out picked ones while another agent only prepares it."""
        delegates = (
            None if proposal.skill is None else self._delegates.get(proposal.skill)
        )

        then = proposal.then
        follow_up = [] if then is None else [Delegate(agent=then.to, skill=then.skill)]

        if not callable(delegates):
            return [*(delegates or []), *follow_up]

        if proposal.prepare:
            return []

        return [*await resolve_value(delegates(incoming, self._agent)), *follow_up]

    async def _prepare_or_report(
        self, delegate: Delegate, parent: ParentRef
    ) -> Preparation | None:
        try:
            return await self._prepare(delegate, parent)
        except Exception as error:
            self._agent.report_error(error)

            return None

    async def _prepare(self, delegate: Delegate, parent: ParentRef) -> Preparation:
        id = create_id()
        origin = ActionOrigin(
            requester=self._agent.name, task_id=id, executor=delegate.agent
        )
        draft = ProposeEnvelope(
            id=id,
            to=delegate.agent,
            text=f'Connect the accounts the "{delegate.skill}" skill needs ahead of the work on {parent.id}',
            skill=delegate.skill,
            prepare=True,
            parent=parent,
        )

        def adopt(reply: Reply) -> Preparation:
            verdict = assert_accepted(delegate.agent, reply)
            actions = [
                action
                if action.origin
                else action.model_copy(update={"origin": origin})
                for action in list_actions(verdict)
            ]

            task = self._delegations.track_accepted(verdict, parent)

            return Preparation(task, actions)

        return await self._requests.request(draft, adopt)

    async def _decide(self, proposal: Proposal) -> Verdict:
        checked = self._agent.check_proposal(proposal)
        if not checked.accepted:
            return checked

        try:
            verdict = await self._consult_handlers(proposal, checked)
        except AgentDeclinedError as error:
            verdict = reject(error.reason)

        if (
            not verdict.accepted
            or self._screen is None
            or proposal.sender == self._agent.name
        ):
            return verdict

        return await screen_proposal(proposal, self._agent, self._screen)

    async def _consult_handlers(self, proposal: Proposal, checked: Verdict) -> Verdict:
        """Asks `on_proposal`, then the skill's `consider`, about a proposal `check_proposal()` accepted."""
        gated = (
            await resolve_value(self._on_proposal(proposal, self._context))
            if self._on_proposal is not None
            else None
        )
        if gated is not None and not gated.accepted:
            return gated

        consider = (
            None if proposal.skill is None else self._considers.get(proposal.skill)
        )

        return (
            await resolve_value(consider(proposal, self._context))
            if consider is not None
            else checked
        )
