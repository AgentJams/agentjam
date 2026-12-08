import asyncio
from dataclasses import dataclass, replace
from typing import Annotated, Literal, Unpack
from uuid import uuid4

import pytest
from pydantic import AnyUrl, BaseModel, Field, HttpUrl, ValidationInfo, field_validator
from pydantic_core import to_json

from agentjam import (
    Agent,
    AgentJamError,
    ConnectOptions,
    IncomingMessage,
    IncomingTask,
    InvalidInputError,
    JsonObject,
    MemoryRelay,
    OutgoingTask,
    Proposal,
    Skill,
    SkillContext,
    TaskCanceledError,
    TaskFailedError,
    TaskRejectedError,
    TimeoutError,
    Verdict,
    accept,
    connect,
    create,
)
from agentjam._files import File
from agentjam._protocol import (
    AcceptEnvelope,
    CancelEnvelope,
    MessageEnvelope,
    ProposeEnvelope,
    ReplyEnvelope,
)
from agentjam._relay.base import Draft
from agentjam._types import SkillHandler
from tests.helpers import (
    ManualRelay,
    launch,
    launched,
    list_texts,
    sleep,
    wait_until,
)

OFFER = ProposeEnvelope(id="p", sender="alice", to="worker", text="Go")

ACKNOWLEDGEMENT = (
    "Passed your message to the running task, which reads it before its next step."
)


class Document(BaseModel):
    url: AnyUrl
    max_words: Annotated[int, Field(le=500)]


class Window(BaseModel):
    start: float
    end: float

    @field_validator("end")
    @classmethod
    def check_end(cls, end: float, info: ValidationInfo) -> float:
        if end <= info.data["start"]:
            raise ValueError("Must come after start")

        return end


class Page(BaseModel):
    url: HttpUrl


class Label(BaseModel):
    label: Literal["urgent", "later"]
    score: Annotated[float, Field(ge=0, le=1)]


class LooseLabel(BaseModel):
    label: str


SUMMARIZE = Skill(name="summarize", description="Summarizes a document", input=Document)

TRANSLATE = Skill(name="translate", description="Translates text")

CLASSIFY = Skill(name="classify", description="Classifies an email", output=Label)

DOCUMENT: JsonObject = {"url": "https://example.com/report", "max_words": 100}

VERDICT = Label(label="urgent", score=0.9)


@dataclass
class Steering:
    alice: Agent
    worker: Agent
    task: OutgoingTask
    opened: asyncio.Event
    take: asyncio.Event
    taken: asyncio.Future[list[list[IncomingMessage]]]
    received: list[IncomingMessage]


def find_last_message(sent: list[Draft]) -> MessageEnvelope | None:
    messages = [draft for draft in sent if isinstance(draft, MessageEnvelope)]

    return messages[-1] if messages else None


async def wait_for_message(relay: ManualRelay) -> MessageEnvelope:
    await wait_until(lambda: find_last_message(relay.sent) is not None)
    message = find_last_message(relay.sent)
    assert message is not None, "wait_until saw the message"

    return message


def construct_reply(message: MessageEnvelope, text: str) -> ReplyEnvelope:
    return ReplyEnvelope(
        id=str(uuid4()), sender=message.to, to="worker", reply_to=message.id, text=text
    )


def read_summary(task: IncomingTask, agent: Agent) -> str:
    return to_json(task.input).decode()


async def start_steering(open: asyncio.Event | None = None) -> Steering:
    """Connects a "worker" whose task opens its inbox once `open` is set, then takes from it twice once `take` is."""
    relay = MemoryRelay()
    opened = asyncio.Event()
    take = asyncio.Event()
    taken: asyncio.Future[list[list[IncomingMessage]]] = (
        asyncio.get_running_loop().create_future()
    )

    received: list[IncomingMessage] = []

    def answer(message: IncomingMessage, agent: Agent) -> str:
        received.append(message)

        return "Answered"

    async def paint(task: IncomingTask, agent: Agent) -> str:
        if open is not None:
            await open.wait()

        inbox = task.open_inbox()
        opened.set()
        await take.wait()
        taken.set_result([inbox.take(), inbox.take()])

        return "Done"

    worker = await launch("worker", network=relay, on_message=answer, on_task=paint)
    alice = await launch("alice", network=relay)
    task = await alice.propose("worker", "Paint the logo")

    return Steering(alice, worker, task, opened, take, taken, received)


async def launch_scribe(**options: Unpack[ConnectOptions]) -> Agent:
    network = MemoryRelay()
    settings: ConnectOptions = {
        "skills": [SUMMARIZE, TRANSLATE],
        "on_task": read_summary,
        **options,
    }

    await launch("scribe", network=network, **settings)

    return await launch("alice", network=network)


async def classify_urgent(task: IncomingTask, agent: Agent) -> str:
    await task.set_output(CLASSIFY, VERDICT)

    return "Urgent"


async def launch_classifier(**options: Unpack[ConnectOptions]) -> Agent:
    network = MemoryRelay()
    settings: ConnectOptions = {
        "skills": [CLASSIFY, TRANSLATE],
        "on_task": classify_urgent,
        **options,
    }

    await launch("classifier", network=network, **settings)

    return await launch("alice", network=network)


async def test_task_messages_ask_the_requester_about_an_incoming_task() -> None:
    relay = ManualRelay()
    answered: asyncio.Future[str] = asyncio.get_running_loop().create_future()

    async def ask(task: IncomingTask, agent: Agent) -> None:
        reply = await task.send("Which format?")
        answered.set_result(reply.text)

    await launch("worker", network=relay, on_task=ask)

    delivery = asyncio.create_task(relay.deliver(OFFER))
    question = await wait_for_message(relay)
    await relay.deliver(construct_reply(question, "PDF"))

    assert (question.to, question.task_id, question.conversation_id) == (
        "alice",
        "p",
        "p",
    )

    assert question.text == "Which format?"
    assert await answered == "PDF"

    await delivery


async def test_task_messages_wait_past_the_timeout_for_the_requesters_answer() -> None:
    relay = ManualRelay()
    answered: asyncio.Future[str] = asyncio.get_running_loop().create_future()

    async def ask(task: IncomingTask, agent: Agent) -> None:
        reply = await task.send("Which format?")
        answered.set_result(reply.text)

    await launch("worker", network=relay, timeout=0.01, on_task=ask)

    delivery = asyncio.create_task(relay.deliver(OFFER))
    question = await wait_for_message(relay)
    await sleep(0.03)
    await relay.deliver(construct_reply(question, "PDF"))

    assert await answered == "PDF"

    await delivery


async def test_task_messages_stop_waiting_for_an_answer_once_the_task_is_canceled() -> (
    None
):
    relay = ManualRelay()
    stopped: asyncio.Future[Exception | None] = (
        asyncio.get_running_loop().create_future()
    )

    async def ask(task: IncomingTask, agent: Agent) -> None:
        try:
            await task.send("Which format?")
        except asyncio.CancelledError:
            stopped.set_result(task.cancellation)
            raise

    await launch("worker", network=relay, on_task=ask)

    delivery = asyncio.create_task(relay.deliver(OFFER))
    await wait_for_message(relay)
    await relay.deliver(
        CancelEnvelope(id="x", sender="alice", to="worker", task_id="p")
    )

    assert isinstance(await stopped, TaskCanceledError)

    await delivery


async def test_task_messages_give_up_on_a_question_after_the_timeout_send_takes() -> (
    None
):
    relay = ManualRelay()
    refusals: list[Exception] = []

    async def ask(task: IncomingTask, agent: Agent) -> None:
        try:
            await task.send("Which format?", timeout=0.01)
        except TimeoutError as error:
            refusals.append(error)

    await launch("worker", network=relay, on_task=ask)

    await relay.deliver(OFFER)

    assert len(refusals) == 1


async def test_task_messages_keep_the_timeout_for_messages_to_other_agents() -> None:
    relay = ManualRelay()
    refusals: list[Exception] = []

    async def ask(task: IncomingTask, agent: Agent) -> None:
        try:
            await agent.send("carol", "Can you help?")
        except TimeoutError as error:
            refusals.append(error)

    await launch("worker", network=relay, timeout=0.01, on_task=ask)

    await relay.deliver(OFFER)

    assert len(refusals) == 1


async def test_task_messages_scope_a_message_to_the_requester_inside_on_task_to_the_task() -> (
    None
):
    relay = ManualRelay()

    async def ask(task: IncomingTask, agent: Agent) -> None:
        await asyncio.gather(
            agent.send("alice", "Still with me?"),
            agent.send("carol", "Can you help?"),
        )

    await launch("worker", network=relay, on_task=ask)

    delivery = asyncio.create_task(relay.deliver(OFFER))
    await wait_until(
        lambda: sum(isinstance(draft, MessageEnvelope) for draft in relay.sent) == 2
    )

    messages = [draft for draft in relay.sent if isinstance(draft, MessageEnvelope)]

    assert [(message.to, message.task_id) for message in messages] == [
        ("alice", "p"),
        ("carol", None),
    ]

    delivery.cancel()


async def test_task_messages_ask_the_executor_about_an_outgoing_task_from_its_handle() -> (
    None
):
    relay = ManualRelay()
    alice = await launch("alice", network=relay)

    proposal = asyncio.create_task(alice.propose("bob", "Go"))
    await wait_until(lambda: len(relay.sent) == 1)
    task_id = relay.sent[0].id
    await relay.deliver(
        AcceptEnvelope(id="a", sender="bob", to="alice", reply_to=task_id)
    )

    task = await proposal
    asking = asyncio.create_task(task.send("How far along?", conversation_id="status"))
    question = await wait_for_message(relay)

    assert (question.to, question.task_id, question.conversation_id) == (
        "bob",
        task_id,
        "status",
    )

    assert question.text == "How far along?"

    asking.cancel()


async def test_task_messages_tell_on_message_which_task_a_message_is_about() -> None:
    relay = ManualRelay()
    received: list[IncomingMessage] = []

    def answer(message: IncomingMessage, agent: Agent) -> str:
        received.append(message)

        return "ok"

    await launch("worker", network=relay, on_message=answer)

    await relay.deliver(
        MessageEnvelope(
            id="m",
            sender="alice",
            to="worker",
            conversation_id="c",
            task_id="t",
            text="Status?",
        )
    )

    assert [(message.task_id, message.text) for message in received] == [
        ("t", "Status?")
    ]


async def test_inbox_queues_the_requesters_steering_messages_with_their_files() -> None:
    steering = await start_steering()
    swatch = File(b"#00f", name="swatch.txt", mime_type="text/plain")

    await steering.opened.wait()
    first = await steering.task.send("Make it blue", attachments=[swatch], steer=True)

    second = await steering.task.send("And bigger", steer=True)
    steering.take.set()
    queued, drained = await steering.taken

    assert [first.text, second.text] == [ACKNOWLEDGEMENT, ACKNOWLEDGEMENT]
    assert [
        (message.sender, message.task_id, message.text, message.steer)
        for message in queued
    ] == [
        ("alice", steering.task.id, "Make it blue", True),
        ("alice", steering.task.id, "And bigger", True),
    ]

    assert queued[0].attachments[0].name == "swatch.txt"
    assert drained == []
    assert steering.received == []


async def test_inbox_leaves_questions_about_a_running_task_to_on_message() -> None:
    steering = await start_steering()

    await steering.opened.wait()
    reply = await steering.task.send("How far along are you?")
    steering.take.set()
    queued, _ = await steering.taken

    assert reply.text == "Answered"
    assert queued == []
    assert [
        (message.task_id, message.text, message.steer) for message in steering.received
    ] == [(steering.task.id, "How far along are you?", False)]


async def test_inbox_passes_steering_to_on_message_until_the_task_opens_its_inbox() -> (
    None
):
    open = asyncio.Event()
    steering = await start_steering(open)

    before = await steering.task.send("Make it red", steer=True)
    open.set()
    await steering.opened.wait()
    after = await steering.task.send("Make it blue", steer=True)
    steering.take.set()
    queued, _ = await steering.taken

    assert [before.text, after.text] == ["Answered", ACKNOWLEDGEMENT]
    assert [message.text for message in queued] == ["Make it blue"]
    assert [(message.text, message.steer) for message in steering.received] == [
        ("Make it red", True)
    ]


async def test_inbox_refuses_steering_with_a_message_about_no_task() -> None:
    steering = await start_steering()

    with pytest.raises(
        AgentJamError, match=r"^Only a message about a task can steer it$"
    ):
        await steering.alice.send("worker", "Make it blue", steer=True)

    steering.take.set()


async def test_inbox_leaves_the_requesters_messages_about_nothing_to_on_message() -> (
    None
):
    steering = await start_steering()

    await steering.opened.wait()
    reply = await steering.alice.send("worker", "Unrelated")
    steering.take.set()
    queued, _ = await steering.taken

    assert reply.text == "Answered"
    assert queued == []
    assert len(steering.received) == 1


async def test_input_hands_the_executor_and_on_proposal_the_input_parsed_by_its_schema() -> (
    None
):
    inputs: list[JsonObject | None] = []

    def record(proposal: Proposal, context: SkillContext) -> Verdict:
        inputs.append(proposal.input.model_dump(mode="json"))

        return accept()

    def summarize(task: IncomingTask[Document], context: SkillContext) -> str:
        inputs.append(task.input.model_dump(mode="json"))

        return f"{task.input.max_words} words of {task.input.url}"

    typed = replace(SUMMARIZE, perform=summarize)
    alice = await launch_scribe(skills=[typed], on_proposal=record)

    task = await alice.propose(
        "scribe", "Summarize it", skill="summarize", input=DOCUMENT
    )

    assert list_texts(await task.result()) == [
        "100 words of https://example.com/report"
    ]

    assert inputs == [DOCUMENT, DOCUMENT]


async def test_input_cant_be_sent_to_a_skill_without_a_schema_which_the_relay_refuses() -> (
    None
):
    alice = await launch_scribe()

    with pytest.raises(InvalidInputError) as refused:
        await alice.propose(
            "scribe", "Translate it", skill="translate", input={"text": "Hola"}
        )

    assert (refused.value.agent, str(refused.value)) == (
        "scribe",
        "Only a proposal for a skill with an input schema can include input",
    )


async def test_input_rejects_what_its_schemas_validators_refuse_before_on_proposal() -> (
    None
):
    book = Skill(name="book", description="Books a time window", input=Window)
    proposals: list[Proposal] = []

    def record(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    alice = await launch_scribe(skills=[book], on_proposal=record)

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose(
            "scribe", "Book it", skill="book", input={"start": 5, "end": 1}
        )

    assert (rejected.value.agent, rejected.value.reason) == (
        "scribe",
        'Input for the "book" skill doesn\'t match its schema: input/end: Value error, Must come after start',
    )

    assert proposals == []


async def test_input_hands_the_executor_its_input_as_the_schema_parsed_it() -> None:
    fetch = Skill(
        name="fetch",
        description="Fetches a page",
        input=Page,
        perform=lambda task, context: task.input.url.host or "",
    )
    alice = await launch_scribe(skills=[fetch])

    task = await alice.propose(
        "scribe", "Fetch it", skill="fetch", input={"url": "https://example.com/report"}
    )

    assert list_texts(await task.result()) == ["example.com"]


async def test_input_hands_on_task_the_raw_input_of_a_skill_without_its_schema() -> (
    None
):
    network = MemoryRelay()
    await create("scribe", network=network, skills=[SUMMARIZE])
    launched.append(await connect("scribe", network=network, on_task=read_summary))
    alice = await launch("alice", network=network)

    task = await alice.propose(
        "scribe", "Summarize it", skill="summarize", input=DOCUMENT
    )

    assert list_texts(await task.result()) == [to_json(DOCUMENT).decode()]


async def test_output_hands_the_requester_the_output_alongside_the_artifacts() -> None:
    alice = await launch_classifier()

    task = await alice.propose("classifier", "Classify it", skill="classify")

    assert await task.get_output() == {"label": "urgent", "score": 0.9}
    assert await task.get_output(CLASSIFY) == VERDICT
    assert list_texts(await task.result()) == ["Urgent"]


async def test_output_is_none_for_a_task_whose_skill_has_no_output_schema() -> None:
    alice = await launch_classifier(on_task=lambda task, agent: "Hola")

    task = await alice.propose("classifier", "Translate it", skill="translate")

    assert await task.get_output() is None


async def test_output_fails_the_task_when_it_doesnt_match_the_skills_schema() -> None:
    alice = await launch_classifier(
        on_task=lambda task, agent: task.set_output(
            CLASSIFY, Label.model_construct(label="urgent", score=3.0)
        )
    )

    task = await alice.propose("classifier", "Classify it", skill="classify")

    with pytest.raises(TaskFailedError) as failed:
        await task.get_output()

    assert (
        str(failed.value)
        == 'Output for the "classify" skill doesn\'t match its schema: output/score: Input should be less than or equal to 1'
    )


async def test_output_fails_a_task_that_completes_without_the_output_its_skill_needs() -> (
    None
):
    alice = await launch_classifier(on_task=lambda task, agent: "Urgent")

    task = await alice.propose("classifier", "Classify it", skill="classify")

    with pytest.raises(TaskFailedError) as failed:
        await task.result()

    assert (
        str(failed.value)
        == 'The "classify" skill has an output schema, so its tasks must call set_output() before they complete'
    )


async def test_output_refuses_to_set_the_output_of_a_task_for_another_skill() -> None:
    alice = await launch_classifier()

    task = await alice.propose("classifier", "Translate it", skill="translate")

    with pytest.raises(
        TaskFailedError,
        match=r'^The task calls for the "translate" skill, so it has no "classify" output$',
    ):
        await task.result()


async def test_output_is_checked_against_the_stored_schema_whichever_set_it() -> None:
    network = MemoryRelay()
    loose = SkillHandler(name="classify", output=LooseLabel)
    await create("classifier", network=network, skills=[CLASSIFY])

    async def classify(task: IncomingTask, agent: Agent) -> None:
        await task.set_output(loose, LooseLabel(label="spam"))

    launched.append(await connect("classifier", network=network, on_task=classify))
    alice = await launch("alice", network=network)

    task = await alice.propose("classifier", "Classify it", skill="classify")

    with pytest.raises(
        TaskFailedError,
        match=r'^Output for the "classify" skill doesn\'t match its schema: output',
    ):
        await task.result()
