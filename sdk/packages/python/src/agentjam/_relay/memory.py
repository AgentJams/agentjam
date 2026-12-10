import asyncio
import base64
from collections.abc import Mapping, Sequence
from typing import assert_never

import httpx

from agentjam._downloads import TextRef
from agentjam._errors import (
    AgentExistsError,
    AgentJamError,
    AgentNotFoundError,
    InvalidInputError,
    MessagesNotAcceptedError,
    SkillRequiredError,
)
from agentjam._files import File, StreamedFile, UploadSource, read_range
from agentjam._inputs import input_problem
from agentjam._protocol import (
    AcceptEnvelope,
    ActionsEnvelope,
    ArtifactEnvelope,
    AttachmentRef,
    BudgetEnvelope,
    CancelEnvelope,
    CollectDraft,
    CommitEnvelope,
    CompleteEnvelope,
    ConnectedAccount,
    ConnectionReadyEnvelope,
    ConnectionRecheckEnvelope,
    ConnectionRelinkEnvelope,
    ConnectionRequiredEnvelope,
    ConnectionRevokedEnvelope,
    ConnectionStoredEnvelope,
    CostDraft,
    DeliveredEnvelope,
    DisconnectEnvelope,
    DispatchDraft,
    DrainDraft,
    ErrorEnvelope,
    FailEnvelope,
    FollowUpEnvelope,
    MessageEnvelope,
    ProposeEnvelope,
    ReattachDraft,
    RecurEnvelope,
    RejectEnvelope,
    ReplyEnvelope,
    RequireEnvelope,
    ScheduleEndEnvelope,
    ScheduleHandoverEnvelope,
    ScheduleStartEnvelope,
    TaskFileRef,
    TaskRecapRef,
    TaskRef,
    TriggerFailedEnvelope,
    TriggerFireDraft,
    TriggerStoppedDraft,
    TriggerSubscribeDraft,
    UpdateEnvelope,
    parse_envelope,
)
from agentjam._relay.base import (
    Connection,
    Draft,
    Receiver,
    SecretGrant,
    SessionEvents,
    SessionOptions,
)
from agentjam._relay.chains import ChainBook
from agentjam._relay.grant_book import GrantBook, RevocationNotice
from agentjam._relay.grants import OAuthChannel
from agentjam._relay.history import TaskHistory
from agentjam._relay.resumes import ResumeLedger, Started
from agentjam._relay.revisions import RevisionLedger
from agentjam._relay.schedules import ScheduleBook
from agentjam._relay.secrets import SecretStub, StubChannel
from agentjam._relay.sessions import (
    Member,
    SessionBook,
    conversation_key,
    request_key,
)
from agentjam._relay.subscriptions import StartedSubscription, SubscriptionBook
from agentjam._relay.texts import TextLedger
from agentjam._relay.uploads import DEFAULT_MIME_TYPE
from agentjam._signals import Signal
from agentjam._skill_checks import (
    assert_skill_cards,
    describe_missing_skill,
    find_proposal_problem,
    list_offered_files,
    list_visible_skills,
)
from agentjam._types import (
    AgentCard,
    AgentQuery,
    ConnectionHolder,
    HistoryPage,
    HistoryQuery,
    JsonObject,
    Message,
    ProfileUpdate,
    StoredAgent,
)
from agentjam._utils import create_id, logger, spawn


def copy_card(card: AgentCard) -> AgentCard:
    return card.model_copy(deep=True)


def is_matching_card(card: AgentCard, query: AgentQuery) -> bool:
    words = [card.name, card.description]
    for skill in card.skills:
        words += [skill.name, skill.description]

    text = " ".join(words).lower()
    is_skilled = not query.skill or any(
        skill.name == query.skill for skill in card.skills
    )

    return is_skilled and (not query.query or query.query.lower() in text)


def construct_file_key(kind: str, id: str) -> str:
    return f"{kind}/{id}"


def construct_missing(name: str) -> AgentJamError:
    return AgentJamError(f'No agent named "{name}" exists. Create it with create()')


async def read_upload(source: UploadSource) -> File:
    if not isinstance(source, StreamedFile):
        return File(
            await read_range(source, 0, source.size), source.name, source.mime_type
        )

    data = b"".join([chunk async for chunk in source.stream])

    return File(data, source.name, source.mime_type)


def reuse_input(proposal: ProposeEnvelope) -> ProposeEnvelope:
    """Merges a follow-up's input over its earlier task's, when both call for the same skill, so it names only what changes."""
    previous = proposal.previous
    if previous is None or previous.input is None or previous.skill != proposal.skill:
        return proposal

    return proposal.model_copy(
        update={"input": {**previous.input, **(proposal.input or {})}}
    )


def assert_proposable(card: AgentCard, proposal: ProposeEnvelope) -> None:
    """Raises what the network fails a proposal with before its executor sees it, which never fails a preparation.

    Raises:
        SkillRequiredError: If it names no skill of an agent that charges for any of them.
        InvalidInputError: If its input doesn't suit its skill's input schema.
    """
    if proposal.prepare:
        return

    skills = list_visible_skills(card, proposal.sender)
    if proposal.skill is None and any(skill.price is not None for skill in skills):
        raise SkillRequiredError(card.name, describe_missing_skill(card.name, skills))

    skill = next((skill for skill in skills if skill.name == proposal.skill), None)
    problem = input_problem(proposal.input, skill)
    if problem is not None:
        raise InvalidInputError(card.name, problem)


async def hand_envelope(recipient: Member, envelope: DeliveredEnvelope) -> None:
    try:
        await recipient.receive(envelope)
    except Exception:
        logger.exception(
            '"%s" failed to handle a %s envelope', recipient.name, envelope.type
        )


class MemoryRelay:
    """An in-process relay for tests and local prototypes whose agents all trust each other.

    Envelopes are delivered asynchronously and round-tripped through JSON while their recipient is connected, and
    nothing is kept for an agent that isn't. An agent may connect many sessions, and each piece of work stays with
    the session it went to, so a task whose requester's session left keeps running unheard, except that a resumable
    task whose executor's session drains or closes moves to the executor's next session, as on the network. Uploads
    stay in memory and reach their recipients as data URLs, as do the received files agents forward, and secret
    connections reach the stubs in `secrets`. Schedules run on their cron or trigger until either agent has no
    session left, as do the subscriptions completed tasks start, and the actions of a delegated task are copied up its
    chain. OAuth connections keep their grants in the relay's memory, shared by every session of their agent. Like the network, it rejects a proposal its executor's card rules out before the executor sees it,
    including one naming no skill to an agent that prices any and input its skill's schema doesn't accept, refuses
    text past the network's caps on a text artifact and on a task's text, refuses messages to a session connected
    without `on_message`, leaves an agent's private skills out of what other agents find, recaps an ended one-off
    task for the follow-ups that name it, and keeps the tasks and schedule runs that `list_history()`,
    `recall_task()` and `last_run()` read.

    Every task runs for free and every agent is public. There are no reviews, disputes, task lists or schedule
    follow-ups.
    """

    def __init__(
        self,
        *,
        secrets: Mapping[str, SecretStub] | None = None,
        humans: Mapping[str, str] | None = None,
    ) -> None:
        """Creates an empty relay.

        Args:
            secrets: Stand-ins for the credentials of secret connections, by provider, which tasks reach through
                `connection_fetch()`.
            humans: The email of the human behind each agent, by agent name, which the chains that agent starts carry
                as `principal` instead of `guest:<agent>`.
        """
        self._stubs = StubChannel({} if secrets is None else secrets)
        self._grants: dict[str, GrantBook] = {}
        self._profiles: dict[str, AgentCard] = {}
        self._sessions = SessionBook()
        self._conversations: dict[str, list[Message]] = {}
        self._unanswered: dict[str, Message] = {}
        self._chains = ChainBook({} if humans is None else dict(humans))
        self._revisions = RevisionLedger()
        self._history = TaskHistory()
        self._texts = TextLedger()
        self._resumes = ResumeLedger()
        self._uploads: dict[str, AttachmentRef] = {}
        self._files: dict[str, AttachmentRef] = {}
        self._accounts: dict[str, list[ConnectedAccount]] = {}
        self._book = ScheduleBook(self._deliver_scheduled)
        self._subscriptions = SubscriptionBook()

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Stores a new agent, filling in the fields `profile` leaves out with an empty profile.

        Args:
            name: The agent's name.
            profile: The agent's profile.
        Returns:
            The stored agent.
        Raises:
            AgentExistsError: If an agent with that name already exists.
            AgentJamError: If a skill's `subscribes` breaks the network's rules.
        """
        if name in self._profiles:
            raise AgentExistsError(f'An agent named "{name}" already exists')

        assert_skill_cards(profile.skills or [])
        card = AgentCard(
            name=name,
            description="" if profile.description is None else profile.description,
            skills=[] if profile.skills is None else profile.skills,
        )
        self._profiles[name] = copy_card(card)

        return StoredAgent(card=copy_card(card))

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Changes only the fields of the agent's stored profile that `profile` sets.

        Args:
            name: The agent's name.
            profile: The fields to change.
        Returns:
            The stored agent.
        Raises:
            AgentJamError: If no agent with that name exists, or a skill's `subscribes` breaks the network's rules.
        """
        card = self._get_profile(name)
        assert_skill_cards(profile.skills or [])
        updated = AgentCard(
            name=name,
            description=card.description
            if profile.description is None
            else profile.description,
            skills=card.skills if profile.skills is None else profile.skills,
        )
        self._profiles[name] = copy_card(updated)

        return StoredAgent(card=copy_card(updated))

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        """Connects an agent the relay stores and starts delivering its envelopes to `receive`.

        Args:
            name: The agent's name.
            receive: Handles each delivered envelope.
            events: Ignored, since a `MemoryRelay` never loses a session.
            options: Names the instance the session runs as.
        Returns:
            The live connection.
        Raises:
            AgentJamError: If no agent with that name exists, or another connection holds the instance.
        """
        if name not in self._profiles:
            raise construct_missing(name)

        options = options or SessionOptions()
        member = Member(name, options.instance_id, options.messages, receive)
        self._sessions.join(member)
        self._resume_on(member)

        return MemoryConnection(self, member)

    def accounts_of(self, requester: str, id: str) -> list[ConnectedAccount]:
        """Returns the accounts the executor connected for a task or schedule, in the order it reported them ready.

        Args:
            requester: The agent that proposed the work.
            id: The task's or schedule's id.
        Returns:
            The accounts, each with the provider it's of.
        """
        accounts = self._accounts.get(request_key(requester, id), [])

        return [account.model_copy(deep=True) for account in accounts]

    def _deliver_to(self, envelope: DeliveredEnvelope, name: str) -> Member | None:
        """Delivers an envelope the relay sends itself to the session of `name` its work is bound to, returning that
        session."""
        recipient = self._sessions.find_recipient(envelope, name)
        if recipient is None:
            return None

        self._sessions.track(envelope, recipient)
        self._deliver(envelope, recipient)

        return recipient

    def _get_grants(self, executor: str) -> GrantBook:
        if executor not in self._grants:
            self._grants[executor] = GrantBook(
                executor,
                lookup=lambda holder: self._chains.find_work(executor, holder),
                on_revoked=lambda notice: self._deliver_revocation(executor, notice),
            )

        return self._grants[executor]

    def _deliver_revocation(self, executor: str, notice: RevocationNotice) -> None:
        """Tells each live session of `executor` that a grant its work held was revoked, as the network does."""
        for member in self._sessions.list_sessions(executor):
            revoked = ConnectionRevokedEnvelope(
                id=create_id(),
                sender=executor,
                to=executor,
                provider=notice.provider,
                principal=notice.principal,
                reason=notice.reason,
                holders=notice.holders,
            )
            self._deliver(revoked, member)

    def _assert_open(self, member: Member) -> None:
        if not self._sessions.is_live(member):
            raise AgentJamError(f'The connection for "{member.name}" is closed')

    def _send(self, member: Member, envelope: Draft) -> None:
        self._assert_open(member)
        stamped = envelope.model_copy(update={"sender": member.name})
        self._route(self._link_uploads(stamped), member)

    def _close(self, member: Member) -> None:
        if self._sessions.is_live(member):
            self._leave(member)

    def _store_upload(self, agent: str, file: File) -> str:
        upload_id = create_id()
        mime_type = file.mime_type or DEFAULT_MIME_TYPE
        encoded = base64.b64encode(file.data).decode()
        self._uploads[request_key(agent, upload_id)] = AttachmentRef(
            attachment_id=upload_id,
            name=file.name,
            mime_type=mime_type,
            size=file.size,
            url=f"data:{mime_type};base64,{encoded}",
        )

        return upload_id

    def _link_uploads(self, envelope: Draft) -> Draft:
        """Links the uploads a proposal, message or reply attaches or a file artifact names, each as a data URL."""
        match envelope:
            case ArtifactEnvelope(upload_id=str(upload_id)) if upload_id:
                upload = self._find_upload(envelope.sender, upload_id)
                self._files[construct_file_key("artifact", envelope.artifact_id)] = (
                    upload.model_copy(
                        update={
                            "attachment_id": envelope.artifact_id,
                            "name": envelope.name or upload.name,
                            "mime_type": envelope.mime_type or upload.mime_type,
                        }
                    )
                )

                return envelope.model_copy(
                    update={"url": upload.url, "size": upload.size}
                )

            case ProposeEnvelope() | MessageEnvelope() | ReplyEnvelope() if (
                envelope.attachments is not None
            ):
                attachments = [
                    self._link_attachment(envelope.sender, attachment)
                    for attachment in envelope.attachments
                ]

                return envelope.model_copy(update={"attachments": attachments})

            case _:
                return envelope

    def _link_attachment(self, agent: str, ref: AttachmentRef) -> AttachmentRef:
        if ref.source is None:
            linked = self._find_upload(agent, ref.attachment_id)
        else:
            file = self._find_file(ref.source)
            linked = file.model_copy(
                update={
                    "attachment_id": ref.attachment_id,
                    "name": file.name if ref.name is None else ref.name,
                    "mime_type": file.mime_type
                    if ref.mime_type is None
                    else ref.mime_type,
                }
            )

        self._files[construct_file_key("attachment", ref.attachment_id)] = linked

        return linked

    def _find_upload(self, agent: str, upload_id: str) -> AttachmentRef:
        upload = self._uploads.get(request_key(agent, upload_id))
        if upload is None:
            raise AgentJamError(f"No upload {upload_id} by {agent}")

        return upload

    def _find_file(self, source: TaskFileRef) -> AttachmentRef:
        file = self._files.get(construct_file_key(source.kind, source.id))
        if file is None:
            raise AgentJamError(
                f"No {source.kind} {source.id} of task {source.task_id}"
            )

        return file

    def _get_profile(self, name: str) -> AgentCard:
        card = self._profiles.get(name)
        if card is None:
            raise construct_missing(name)

        return card

    def _find_cards(self, query: AgentQuery, viewer: str) -> list[AgentCard]:
        profiles = (self._get_profile(name) for name in self._sessions.list_names())
        cards = (
            profile.model_copy(
                update={"skills": list_visible_skills(profile, viewer)}, deep=True
            )
            for profile in profiles
        )

        return [card for card in cards if is_matching_card(card, query)]

    def _leave(self, member: Member) -> None:
        for released in self._resumes.release(member):
            self._sessions.hold(released.requester, released.id)

        abandoned = self._sessions.leave(member)
        if not self._sessions.is_connected(member.name):
            self._book.leave(member.name)

        if heir := self._sessions.find_session(member.name):
            self._resume_on(heir)

        for peer, ids in abandoned.items():
            notice = DisconnectEnvelope(
                id=create_id(), sender=member.name, to=peer.name, abandoned=ids
            )
            self._deliver(notice, peer)

    def _route(self, envelope: Draft, sender: Member) -> None:
        self._resumes.assert_current(envelope, sender)
        match envelope:
            case CollectDraft() | ReattachDraft() | CostDraft() | TriggerStoppedDraft():
                return

            case DrainDraft():
                self._drain(sender)

            case TriggerFireDraft():
                self._book.trigger(envelope)

            case TriggerSubscribeDraft():
                self._book.subscribe(envelope)

            case DispatchDraft():
                self._book.dispatch(envelope)

            case _:
                self._route_peer(envelope, sender)

    def _route_peer(self, envelope: DeliveredEnvelope, sender: Member) -> None:
        if isinstance(envelope, ProposeEnvelope) and envelope.then is not None:
            raise AgentJamError(
                "MemoryRelay doesn't run schedule follow-ups, so propose the schedule without then"
            )

        if isinstance(envelope, ArtifactEnvelope):
            self._texts.count(envelope)

        recipient = self._sessions.find_recipient(envelope, envelope.to, sender)
        if recipient is None:
            raise AgentNotFoundError(envelope.to)

        if isinstance(envelope, ProposeEnvelope):
            if envelope.previous is None:
                previous = self._history.recap_followed(envelope)
                envelope = envelope.model_copy(update={"previous": previous})

            envelope = reuse_input(envelope)
            card = self._get_profile(envelope.to)
            problem = find_proposal_problem(
                card,
                envelope,
                list_offered_files(envelope),
                prepare=bool(envelope.prepare),
            )
            if problem is not None:
                self._refuse(envelope, problem, sender)
                return

            assert_proposable(card, envelope)

        if isinstance(envelope, MessageEnvelope):
            if not recipient.messages:
                raise MessagesNotAcceptedError(envelope.to)

            self._deliver_message(envelope, recipient, sender)
            return

        if isinstance(envelope, ReplyEnvelope):
            self._record(envelope)

        if isinstance(envelope, ErrorEnvelope):
            self._unanswered.pop(request_key(envelope.to, envelope.reply_to), None)

        routed, started = self._stamp(envelope)
        if isinstance(routed, ProposeEnvelope) and self._is_resumable(routed):
            self._resumes.start(routed, recipient)

        self._observe(routed)
        self._sessions.track(routed, recipient, sender)
        self._deliver(self._revisions.revise(routed), recipient)
        if isinstance(
            routed, AcceptEnvelope | RequireEnvelope | RejectEnvelope | ErrorEnvelope
        ):
            self._book.respond(routed)

        if isinstance(routed, ConnectionReadyEnvelope):
            self._complete_action(routed)

        if started is not None:
            self._start_subscription(started)

    def _drain(self, member: Member) -> None:
        """Stops sending a session new work, and marks the resumable tasks it runs to move to the next session to connect."""
        self._sessions.drain(member)
        self._resumes.release(member)

    def _resume_on(self, member: Member) -> None:
        """Moves the resumable tasks and runs waiting for another session of `member`'s agent to it, each as its next
        attempt."""
        for moved in self._resumes.claim(member):
            requester, id = moved.requester, moved.id
            children = self._chains.list_open_children(requester, id)
            for child in children:
                self._sessions.rebind(member.name, child.id, "requester", member)

            self._sessions.rebind(requester, id, "executor", member)
            self._revisions.end(requester, id)
            self._deliver(
                moved.envelope.model_copy(update={"children": children or None}),
                member,
            )

    def _is_resumable(self, started: Started) -> bool:
        card = next(
            (
                skill
                for skill in self._get_profile(started.to).skills
                if skill.name == started.skill
            ),
            None,
        )
        is_work = isinstance(started, RecurEnvelope) or (
            started.cron is None and started.trigger is None and not started.prepare
        )

        return card is not None and card.resumable is True and is_work

    def _refuse(self, proposal: ProposeEnvelope, reason: str, sender: Member) -> None:
        """Rejects a proposal on its executor's behalf, as the network does for one its card rules out."""
        rejection = RejectEnvelope(
            id=create_id(),
            sender=proposal.to,
            to=proposal.sender,
            reply_to=proposal.id,
            reason=reason,
        )
        self._deliver(rejection, sender)

    def _stamp(
        self, envelope: DeliveredEnvelope
    ) -> tuple[DeliveredEnvelope, StartedSubscription | None]:
        """Adds what the relay sets on an envelope before delivering it, and checks the subscription a completion starts."""
        match envelope:
            case ProposeEnvelope():
                principal = self._chains.propose(envelope)

                return envelope.model_copy(update={"principal": principal}), None

            case CompleteEnvelope():
                card = self._get_profile(envelope.sender)
                completion = self._subscriptions.complete(envelope, card)

                return completion.completion, completion.started

            case _:
                return envelope, None

    def _start_subscription(self, started: StartedSubscription) -> None:
        schedule = started.schedule
        self._get_grants(schedule.executor).hand_over(
            ConnectionHolder(requester=schedule.requester, id=started.task_id),
            ConnectionHolder(requester=schedule.requester, id=schedule.id),
        )
        self._sessions.bind_started(schedule.requester, started.task_id, schedule.id)
        self._book.start(schedule)

    def _observe(self, envelope: DeliveredEnvelope) -> None:
        match envelope:
            case ProposeEnvelope():
                self._subscriptions.propose(envelope)
                self._history.propose(envelope)
                self._book.propose(envelope)

            case RequireEnvelope():
                self._deliver_all(self._chains.require(envelope))

            case ConnectionRequiredEnvelope():
                self._deliver_all(self._chains.require_access(envelope))

            case AcceptEnvelope():
                self._resumes.accept(envelope.to, envelope.reply_to)
                self._history.start(envelope.to, envelope.reply_to)
                self._revisions.end(envelope.to, envelope.reply_to)

            case RejectEnvelope() | ErrorEnvelope():
                self._history.forget(envelope.to, envelope.reply_to)
                self._end_work(envelope.to, envelope.reply_to)

            case CompleteEnvelope():
                self._history.end(envelope.to, envelope.task_id, "completed")
                self._end_work(envelope.to, envelope.task_id)

            case FailEnvelope():
                self._history.end(
                    envelope.to, envelope.task_id, "failed", envelope.error
                )
                self._end_work(envelope.to, envelope.task_id)

            case CancelEnvelope():
                self._history.end(envelope.sender, envelope.task_id, "canceled")
                self._end_work(envelope.sender, envelope.task_id)

            case UpdateEnvelope():
                self._history.update(envelope)

            case ArtifactEnvelope():
                self._history.deliver(envelope)

            case CommitEnvelope():
                self._resumes.commit(envelope.to, envelope.task_id)

            case ScheduleEndEnvelope():
                self._book.end(envelope)

            case (
                MessageEnvelope()
                | ReplyEnvelope()
                | BudgetEnvelope()
                | ActionsEnvelope()
                | RecurEnvelope()
                | DisconnectEnvelope()
                | ScheduleStartEnvelope()
                | ScheduleHandoverEnvelope()
                | TriggerFailedEnvelope()
                | FollowUpEnvelope()
                | ConnectionStoredEnvelope()
                | ConnectionRelinkEnvelope()
                | ConnectionRecheckEnvelope()
            ):
                return

            case ConnectionRevokedEnvelope():
                self._end_revoked(envelope)

            case ConnectionReadyEnvelope():
                self._record_account(envelope)

            case _:
                assert_never(envelope)

    def _complete_action(self, ready: ConnectionReadyEnvelope) -> None:
        """Completes an action up its chain, starting each schedule it left waiting on nothing, then rechecks the human's other work awaiting it."""
        completion = self._chains.complete(ready)
        self._deliver_all(completion.notices)
        for origin in completion.done:
            self._book.activate(origin.requester, origin.task_id)

        self._deliver_all(self._chains.recheck(ready))

    def _end_revoked(self, revoked: ConnectionRevokedEnvelope) -> None:
        """Ends the requester's tasks and schedules among the holders of a grant its executor lost."""
        reason = (
            revoked.reason
            if revoked.reason is not None
            else "The executor lost access to an account the work needs"
        )
        requester, executor = revoked.to, revoked.sender
        held = [
            holder.id
            for holder in revoked.holders or []
            if holder.requester == requester
        ]

        for id in held:
            if self._book.revoke(requester, id, reason):
                continue

            self._end_work(requester, id)
            self._deliver_to(
                FailEnvelope(
                    id=create_id(),
                    sender=executor,
                    to=requester,
                    task_id=id,
                    error=reason,
                    code="connection_revoked",
                ),
                requester,
            )
            self._deliver_to(
                CancelEnvelope(
                    id=create_id(),
                    sender=requester,
                    to=executor,
                    task_id=id,
                    reason=reason,
                    code="connection_revoked",
                ),
                executor,
            )

    def _record_account(self, ready: ConnectionReadyEnvelope) -> None:
        if ready.account is None:
            return

        key = request_key(ready.to, ready.proposal_id)
        self._accounts[key] = [*self._accounts.get(key, []), ready.account]

    def _end_work(self, requester: str, id: str) -> None:
        self._texts.end(requester, id)
        self._resumes.end(requester, id)
        self._revisions.end(requester, id)
        self._deliver_all(self._chains.end(requester, id))

    def _deliver_message(
        self, envelope: MessageEnvelope, recipient: Member, sender: Member
    ) -> None:
        history = self._get_history(
            envelope.sender, envelope.to, envelope.conversation_id
        )
        if all(turn.id != envelope.id for turn in history):
            self._unanswered[request_key(envelope.sender, envelope.id)] = Message(
                id=envelope.id,
                sender=envelope.sender,
                to=envelope.to,
                conversation_id=envelope.conversation_id,
                text=envelope.text,
            )

        self._sessions.track(envelope, recipient, sender)
        self._deliver(envelope.model_copy(update={"history": list(history)}), recipient)

    def _record(self, reply: ReplyEnvelope) -> None:
        message = self._unanswered.pop(request_key(reply.to, reply.reply_to), None)
        if message is None:
            return

        answer = Message(
            id=reply.id,
            sender=reply.sender,
            to=reply.to,
            conversation_id=message.conversation_id,
            text=reply.text,
        )
        history = self._get_history(message.sender, message.to, message.conversation_id)
        history.extend([message, answer])

    def _get_history(
        self, first: str, second: str, conversation_id: str
    ) -> list[Message]:
        key = conversation_key(first, second, conversation_id)

        return self._conversations.setdefault(key, [])

    def _deliver_scheduled(self, recipient: str, envelope: DeliveredEnvelope) -> None:
        if isinstance(envelope, RecurEnvelope):
            self._deliver_run(envelope, recipient)
        else:
            self._deliver_to(envelope, recipient)

    def _deliver_run(self, run: RecurEnvelope, recipient: str) -> None:
        """Delivers a schedule's run, following it to move once its executor's session leaves if its skill is
        resumable."""
        self._chains.recur(run)
        self._history.recur(run)

        member = self._deliver_to(run, recipient)
        if member is not None and recipient == run.to and self._is_resumable(run):
            self._resumes.start(run, member)

    def _deliver_all(self, envelopes: Sequence[DeliveredEnvelope]) -> None:
        for envelope in envelopes:
            self._deliver_to(envelope, envelope.to)

    def _deliver(self, envelope: DeliveredEnvelope, recipient: Member) -> None:
        wire = envelope.to_wire()
        asyncio.get_running_loop().call_soon(self._receive, recipient, wire)

    def _receive(self, recipient: Member, wire: JsonObject) -> None:
        if self._sessions.is_live(recipient):
            spawn(hand_envelope(recipient, parse_envelope(wire)))


class MemoryConnection:
    """One session of an agent on a `MemoryRelay`."""

    def __init__(self, relay: MemoryRelay, member: Member) -> None:
        self._relay = relay
        self._member = member

    @property
    def name(self) -> str:
        return self._member.name

    @property
    def card(self) -> AgentCard:
        return copy_card(self._relay._get_profile(self.name))

    @property
    def claim_url(self) -> str | None:
        return None

    @property
    def payouts_url(self) -> str | None:
        return None

    @property
    def credentials(self) -> "MemoryCredentials":
        return MemoryCredentials(self._relay._stubs, self._relay._get_grants(self.name))

    async def send(self, envelope: Draft) -> None:
        self._relay._send(self._member, envelope)

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        return self._relay._find_cards(query, self.name)

    async def upload(self, source: UploadSource, signal: Signal | None = None) -> str:
        self._relay._assert_open(self._member)
        file = await read_upload(source)

        return self._relay._store_upload(self.name, file)

    async def recall(self, task: TaskRef) -> TaskRecapRef:
        return self._relay._history.recall(self.name, task).model_copy(deep=True)

    async def history(self, anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        return self._relay._history.list_page(self.name, anchor, query)

    async def read_text(self, text: TextRef) -> str:
        return self._relay._history.read_text(self.name, text)

    async def close(self) -> None:
        self._relay._close(self._member)


class MemoryCredentials:
    """The stubs a `MemoryRelay` hands secret connections' requests to, and the grants of one agent's OAuth connections."""

    def __init__(self, stubs: StubChannel, oauth: OAuthChannel) -> None:
        self._stubs = stubs
        self._oauth = oauth

    @property
    def oauth(self) -> OAuthChannel:
        return self._oauth

    async def authorize(self, grant: SecretGrant) -> str | None:
        return await self._stubs.authorize(grant)

    async def release(self, grant: SecretGrant) -> None:
        await self._stubs.release(grant)

    async def config(self, grant: SecretGrant) -> dict[str, str]:
        return await self._stubs.config(grant)

    async def fetch(self, grant: SecretGrant, request: httpx.Request) -> httpx.Response:
        return await self._stubs.fetch(grant, request)
