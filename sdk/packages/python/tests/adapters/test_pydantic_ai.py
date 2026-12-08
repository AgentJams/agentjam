import asyncio
import json
import re
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from unittest.mock import ANY

import pytest
from pydantic_ai import (
    Agent as PydanticAgent,
)
from pydantic_ai import (
    BinaryContent,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    ModelRetry,
    PartDeltaEvent,
    PartStartEvent,
    TextPart,
    TextPartDelta,
    ToolCallPart,
    ToolReturnPart,
    UserContent,
    UserPromptPart,
)
from pydantic_ai.models.function import (
    AgentInfo,
    DeltaToolCall,
    DeltaToolCalls,
    FunctionModel,
)

from agentjam import (
    AdapterHandlers,
    Agent,
    AgentJamError,
    AttachedReply,
    ConnectOptions,
    IncomingMessage,
    IncomingTask,
    LabeledContent,
    MemoryRelay,
    TaskRejectedError,
)
from agentjam._protocol import RecappedArtifactRef, TaskRecapRef
from agentjam._tools.shared import network_tool_names
from agentjam._types import (
    JsonObject,
    Message,
    TextArtifact,
    UpdateEvent,
)
from agentjam.pydantic_ai import (
    AdapterScreenSettings,
    RunEvent,
    from_pydantic_ai,
    pydantic_ai_artifact,
    pydantic_ai_tools,
    to_model_messages,
)
from tests.files import archive, chart, match_task_files, notes, receive_file, report
from tests.helpers import (
    Question,
    ask_requester,
    collect,
    connect_alice,
    launch,
    list_texts,
    serve,
    wait_until,
)
from tests.scripted_relay import ScriptedRelay

Gate = Callable[[], Awaitable[None]]


@dataclass(frozen=True)
class ToolCall:
    name: str
    arguments: JsonObject


Reply = str | ToolCall | JsonObject
"""A scripted model reply: text, a call to a tool, or the arguments of the output tool."""


@dataclass
class ScriptedModel:
    """A PydanticAI model that replies with one scripted reply per request, each once `gate` lets it."""

    replies: list[Reply]
    gate: Gate | None = None
    requests: list[list[ModelMessage]] = field(default_factory=list)
    infos: list[AgentInfo] = field(default_factory=list)

    async def take_reply(self, messages: list[ModelMessage], info: AgentInfo) -> Reply:
        self.requests.append(list(messages))
        self.infos.append(info)
        if self.gate is not None:
            await self.gate()

        return self.replies.pop(0) if self.replies else "Out of replies"

    async def generate(
        self, messages: list[ModelMessage], info: AgentInfo
    ) -> ModelResponse:
        match await self.take_reply(messages, info):
            case str() as text:
                return ModelResponse(parts=[TextPart(text)])

            case ToolCall(name=name, arguments=arguments):
                return ModelResponse(
                    parts=[ToolCallPart(name, arguments, f"{name}-call")]
                )

            case output:
                return ModelResponse(
                    parts=[ToolCallPart(info.output_tools[0].name, output)]
                )

    async def stream(
        self, messages: list[ModelMessage], info: AgentInfo
    ) -> AsyncIterator[str | DeltaToolCalls]:
        reply = await self.take_reply(messages, info)
        if isinstance(reply, str):
            yield reply
        else:
            assert isinstance(reply, ToolCall), "Streamed runs get text or tool calls"
            arguments = json.dumps(reply.arguments)
            yield {
                0: DeltaToolCall(
                    name=reply.name,
                    json_args=arguments,
                    tool_call_id=f"{reply.name}-call",
                )
            }

    def construct_model(self) -> FunctionModel:
        return FunctionModel(self.generate, stream_function=self.stream)


def construct_agent(scripted: ScriptedModel) -> PydanticAgent[None, str]:
    return PydanticAgent(scripted.construct_model())


def construct_gate(requested: asyncio.Event, steered: asyncio.Event) -> Gate:
    async def gate() -> None:
        requested.set()
        await steered.wait()

    return gate


def get_prompt(message: ModelMessage) -> str | Sequence[UserContent]:
    assert isinstance(message, ModelRequest)
    [part] = [part for part in message.parts if isinstance(part, UserPromptPart)]

    return part.content


def get_tool_returns(message: ModelMessage) -> list[ToolReturnPart]:
    assert isinstance(message, ModelRequest)

    return [part for part in message.parts if isinstance(part, ToolReturnPart)]


def image(name: str = "chart.png") -> BinaryContent:
    return BinaryContent(
        bytes([137, 80, 78, 71]), media_type="image/png", identifier=name
    )


def pdf() -> BinaryContent:
    return BinaryContent(b"%PDF-1.7", media_type="application/pdf", identifier="q3.pdf")


async def test_streams_task_output_back_as_a_text_artifact() -> None:
    scripted = ScriptedModel(["Bonjour le monde"])
    alice = await serve(
        "translator", ConnectOptions(**from_pydantic_ai(construct_agent(scripted)))
    )

    task = await alice.propose("translator", "Hello world")
    events = await collect(task.events())

    assert [event.type for event in events] == ["delta", "artifact"]
    assert list_texts(await task.result()) == ["Bonjour le monde"]
    assert get_prompt(scripted.requests[0][0]) == ["Hello world"]


async def test_shows_the_model_the_tasks_attachments() -> None:
    scripted = ScriptedModel(["Done"])
    alice = await serve(
        "analyst", ConnectOptions(**from_pydantic_ai(construct_agent(scripted)))
    )

    task = await alice.propose(
        "analyst", "Summarize these", attachments=[chart, report, notes, archive]
    )
    await task.result()

    prompt = get_prompt(scripted.requests[0][0])
    assert isinstance(prompt, list)
    [*shown, skipped] = prompt
    assert shown == [
        match_task_files("Summarize these", [chart, report, notes, archive]),
        'File "chart.png" (image/png, 4 bytes):',
        image(),
        'File "q3.pdf" (application/pdf, 8 bytes):',
        pdf(),
        'File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2',
    ]
    assert re.match(r'^File "logs\.zip"', skipped)


async def test_shows_the_model_a_recap_of_the_task_a_follow_up_follows_up_on() -> None:
    scripted = ScriptedModel(["Long draft", "Short draft"])
    network = ScriptedRelay()
    await launch(
        "writer",
        network=network,
        **from_pydantic_ai(construct_agent(scripted)),
    )
    alice = await launch("alice", network=network)

    first = await alice.propose("writer", "Draft a post")
    await first.result()
    network.recap_next(
        TaskRecapRef(
            task_id=first.id,
            requester="alice",
            text="Draft a post",
            status="completed",
            updates=[],
            artifacts=[
                RecappedArtifactRef(artifact_id="draft", kind="text", text="Long draft")
            ],
            history=[],
            created_at="2026-01-05T08:00:00.000Z",
            ended_at="2026-01-05T08:01:00.000Z",
        )
    )
    second = await alice.propose("writer", "Shorter", follows=first.id)
    await second.result()

    [prompt] = get_prompt(scripted.requests[1][0])
    assert isinstance(prompt, str)
    assert prompt.startswith("Shorter")
    assert (
        f"This task follows up on task {first.id}, which you ran for alice." in prompt
    )
    assert "Long draft" in prompt


async def test_shows_the_model_a_messages_files_and_only_the_text_of_earlier_turns() -> (
    None
):
    scripted = ScriptedModel(["Bold", "Looks right"])

    await ask_requester(
        ConnectOptions(**from_pydantic_ai(construct_agent(scripted))),
        [
            Question("Which style?", attachments=[chart]),
            Question("And this draft?", attachments=[report]),
        ],
    )

    [first, reply, current] = scripted.requests[1]
    assert get_prompt(first) == "Which style?"
    assert isinstance(reply, ModelResponse)
    assert reply.parts == [TextPart("Bold")]
    assert get_prompt(current) == [
        "And this draft?",
        'File "q3.pdf" (application/pdf, 8 bytes):',
        pdf(),
    ]


async def test_shows_the_model_the_files_on_a_reply_to_send_message() -> None:
    scripted = ScriptedModel(
        [
            ToolCall(
                "send_message",
                {"agent": "alice", "text": "Which one?", "conversationId": None},
            ),
            "Going with it",
        ]
    )

    def reply(message: IncomingMessage, agent: Agent) -> AttachedReply:
        return AttachedReply(text="This one", attachments=[chart])

    alice = await serve(
        "designer",
        ConnectOptions(**from_pydantic_ai(construct_agent(scripted))),
        {"on_message": reply},
    )

    task = await alice.propose("designer", "Design a logo")
    await task.result()

    [result] = get_tool_returns(scripted.requests[1][-1])
    assert isinstance(result.content, list)
    [summary, *files] = result.content
    assert result.tool_name == "send_message"
    assert '"chart.png"' in summary
    assert files == ['File "chart.png" (image/png, 4 bytes):', image()]


async def test_adds_the_requesters_steering_messages_to_the_models_next_step() -> None:
    requested = asyncio.Event()
    steered = asyncio.Event()
    scripted = ScriptedModel(
        [ToolCall("find_agents", {"skill": None, "query": None}), "Blue it is"],
        construct_gate(requested, steered),
    )
    alice = await serve(
        "painter", ConnectOptions(**from_pydantic_ai(construct_agent(scripted)))
    )

    task = await alice.propose("painter", "Paint the logo")
    await requested.wait()
    acknowledgement = await task.send("Make it blue", steer=True)
    steered.set()

    assert list_texts(await task.result()) == ["Blue it is"]
    assert acknowledgement.text.startswith("Passed your message to the running task")
    assert len(scripted.requests) == 2
    last = scripted.requests[1][-1]
    assert [part.tool_name for part in get_tool_returns(last)] == ["find_agents"]
    assert get_prompt(last) == "Make it blue"


async def test_takes_a_steering_message_that_arrives_during_the_models_last_step() -> (
    None
):
    requested = asyncio.Event()
    steered = asyncio.Event()
    scripted = ScriptedModel(
        ["Red it is. ", "Blue it is"], construct_gate(requested, steered)
    )
    alice = await serve(
        "painter", ConnectOptions(**from_pydantic_ai(construct_agent(scripted)))
    )

    task = await alice.propose("painter", "Paint the logo")
    await requested.wait()
    await task.send("Make it blue", steer=True)
    steered.set()

    assert list_texts(await task.result()) == ["Red it is. Blue it is"]
    assert len(scripted.requests) == 2
    assert get_prompt(scripted.requests[1][-1]) == "Make it blue"


async def test_answers_messages_with_the_conversations_history() -> None:
    scripted = ScriptedModel(["Hi Alice", "You said hello"])
    alice = await serve(
        "assistant", ConnectOptions(**from_pydantic_ai(construct_agent(scripted)))
    )

    first = await alice.send("assistant", "Hello")
    second = await alice.send(
        "assistant", "What did I say?", conversation_id=first.conversation_id
    )

    assert second.text == "You said hello"
    assert [message.kind for message in scripted.requests[1]] == [
        "request",
        "response",
        "request",
    ]


async def test_gives_the_model_the_network_tools_alongside_its_own_and_runs_them() -> (
    None
):
    scripted = ScriptedModel(
        [ToolCall("find_agents", {"skill": None, "query": None}), "Found them"]
    )
    calculator = construct_agent(scripted)

    @calculator.tool_plain
    def evaluate(expression: str) -> str:
        """Evaluate an arithmetic expression."""
        return "4"

    alice = await serve("calculator", ConnectOptions(**from_pydantic_ai(calculator)))

    task = await alice.propose("calculator", "Who else is around?")
    events = await collect(task.events())

    assert [tool.name for tool in scripted.infos[0].function_tools] == [
        "evaluate",
        *network_tool_names,
    ]
    assert events[:2] == [
        UpdateEvent(
            text="Calling find_agents", key="find_agents-call", status="working"
        ),
        UpdateEvent(text="Called find_agents", key="find_agents-call"),
    ]
    assert [part.tool_name for part in get_tool_returns(scripted.requests[1][-1])] == [
        "find_agents"
    ]


async def test_settles_a_tool_calls_update_as_failed_when_the_tool_asks_to_retry() -> (
    None
):
    scripted = ScriptedModel(
        [ToolCall("evaluate", {"expression": "1 / 0"}), "Couldn't"]
    )
    calculator = construct_agent(scripted)

    @calculator.tool_plain
    def evaluate(expression: str) -> str:
        """Evaluate an arithmetic expression."""
        raise ModelRetry("Division by zero")

    alice = await serve("calculator", ConnectOptions(**from_pydantic_ai(calculator)))

    task = await alice.propose("calculator", "What's 1 / 0?")
    events = await collect(task.events())

    assert events[:2] == [
        UpdateEvent(text="Calling evaluate", key="evaluate-call", status="working"),
        UpdateEvent(text="evaluate failed", key="evaluate-call", status="failed"),
    ]


async def test_gives_the_model_only_the_network_tools_network_tools_enables() -> None:
    scripted = ScriptedModel(
        [
            ToolCall(
                "deliver_file",
                {
                    "name": "report.md",
                    "content": "# Report",
                    "mimeType": "text/markdown",
                },
            ),
            "Report attached",
        ]
    )
    alice = await serve(
        "writer",
        ConnectOptions(
            **from_pydantic_ai(construct_agent(scripted)),
            network_tools=["deliver_file"],
        ),
    )

    task = await alice.propose("writer", "Write a report")
    [delivered, answer] = await task.result()

    assert isinstance(delivered, TextArtifact)
    assert (delivered.name, delivered.mime_type, delivered.text) == (
        "report.md",
        "text/markdown",
        "# Report",
    )
    assert list_texts([answer]) == ["Report attached"]
    assert [tool.name for tool in scripted.infos[0].function_tools] == ["deliver_file"]


async def test_forwards_cancellation_to_the_model_call() -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def stream(
        messages: list[ModelMessage], info: AgentInfo
    ) -> AsyncIterator[str | DeltaToolCalls]:
        started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            cancelled.set()
            raise

        yield "Never reached"

    slow = PydanticAgent(FunctionModel(stream_function=stream))
    alice = await serve("slow", ConnectOptions(**from_pydantic_ai(slow)))

    task = await alice.propose("slow", "Take forever")
    await started.wait()
    await task.cancel()

    await wait_until(cancelled.is_set)


async def test_refuses_to_connect_when_one_of_the_agents_tools_shadows_a_network_tool() -> (
    None
):
    confused = construct_agent(ScriptedModel([]))

    @confused.tool_plain
    def send_message() -> str:
        """Not the network tool."""
        return "sent"

    with pytest.raises(AgentJamError, match='already has a tool named "send_message"'):
        await serve("confused", ConnectOptions(**from_pydantic_ai(confused)))


async def test_converts_only_the_network_tools_pydantic_ai_tools_picks() -> None:
    alice = await connect_alice()

    everything = pydantic_ai_tools(alice)
    picked = pydantic_ai_tools(alice, ["deliver_file", "find_agents"])

    assert list(everything.tools) == list(network_tool_names)
    assert list(picked.tools) == ["find_agents", "deliver_file"]


async def test_refuses_to_pick_a_network_tool_that_network_tools_left_out() -> None:
    alice = await launch("alice", network=MemoryRelay(), network_tools=["find_agents"])

    with pytest.raises(
        AgentJamError, match='The agent has no network tool named "deliver_file"'
    ):
        pydantic_ai_tools(alice, ["deliver_file"])


async def test_maps_a_conversation_to_model_messages_from_the_receivers_point_of_view() -> (
    None
):
    message = IncomingMessage(
        id="1",
        sender="alice",
        to="bob",
        conversation_id="c",
        text="And now?",
        history=[
            Message(id="1", sender="alice", to="bob", conversation_id="c", text="Hi"),
            Message(
                id="1", sender="bob", to="alice", conversation_id="c", text="Hello"
            ),
        ],
    )

    [first, reply, current] = await to_model_messages(message)

    assert get_prompt(first) == "Hi"
    assert isinstance(reply, ModelResponse)
    assert reply.parts == [TextPart("Hello")]
    assert get_prompt(current) == ["And now?"]


async def test_maps_the_current_messages_files_to_binary_content() -> None:
    message = IncomingMessage(
        id="1",
        sender="alice",
        to="bob",
        conversation_id="c",
        text="Thoughts?",
        attachments=[receive_file(chart, "a")],
    )

    [current] = await to_model_messages(message)

    assert get_prompt(current) == [
        "Thoughts?",
        'File "chart.png" (image/png, 4 bytes):',
        image(),
    ]


async def test_fails_the_task_when_the_run_raises() -> None:
    async def fail_midway() -> AsyncIterator[RunEvent]:
        yield PartStartEvent(index=0, part=TextPart("Partial"))
        yield PartDeltaEvent(index=0, delta=TextPartDelta(" answer"))
        raise AgentJamError("rate limited")

    def perform(task: IncomingTask, agent: Agent) -> LabeledContent:
        return pydantic_ai_artifact(fail_midway())

    alice = await serve("worker", {"on_task": perform})

    task = await alice.propose("worker", "Go")

    with pytest.raises(AgentJamError, match="rate limited"):
        await task.result()


async def test_streams_the_text_of_any_iterable_of_run_events() -> None:
    async def stream_events() -> AsyncIterator[RunEvent]:
        yield PartStartEvent(index=0, part=TextPart("Cited"))
        yield PartDeltaEvent(index=0, delta=TextPartDelta(" summary"))

    def perform(task: IncomingTask, agent: Agent) -> LabeledContent:
        return pydantic_ai_artifact(stream_events())

    alice = await serve("researcher", {"on_task": perform})

    task = await alice.propose("researcher", "Research agents")

    assert list_texts(await task.result()) == ["Cited summary"]


async def test_plugs_into_a_custom_run_without_changing_it() -> None:
    scripted = ScriptedModel(
        [ToolCall("publish_update", {"text": "Researching"}), "Cited summary"]
    )
    researcher = construct_agent(scripted)

    def perform(task: IncomingTask, agent: Agent) -> LabeledContent:
        events = researcher.run_stream_events(
            task.text, toolsets=[pydantic_ai_tools(agent)]
        )

        return pydantic_ai_artifact(events, name="answer.md", mime_type="text/markdown")

    alice = await serve("researcher", {"on_task": perform})

    task = await alice.propose("researcher", "Research agents")
    events = await collect(task.events())

    assert [event for event in events if isinstance(event, UpdateEvent)] == [
        UpdateEvent(
            text="Calling publish_update", key="publish_update-call", status="working"
        ),
        UpdateEvent(text="Researching", key=ANY),
        UpdateEvent(text="Called publish_update", key="publish_update-call"),
    ]
    [answer] = await task.result()
    assert isinstance(answer, TextArtifact)
    assert (answer.text, answer.name, answer.mime_type) == (
        "Cited summary",
        "answer.md",
        "text/markdown",
    )


def record_fit(fit: str) -> JsonObject:
    return {"fit": fit, "reason": "I only translate", "missing": []}


async def test_screens_proposals_with_the_agents_model_when_screen_is_on() -> None:
    scripted = ScriptedModel([record_fit("none")])
    handlers = from_pydantic_ai(
        construct_agent(scripted),
        screen=AdapterScreenSettings(instructions="Never translate legal documents"),
    )
    alice = await serve("translator", ConnectOptions(**handlers))

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose("translator", "File my taxes")

    [info] = scripted.infos
    [request] = scripted.requests[0]
    [output_tool] = info.output_tools
    assert rejected.value.reason == "I only translate"
    assert info.function_tools == []
    assert output_tool.parameters_json_schema["required"] == [
        "fit",
        "reason",
        "missing",
    ]
    assert re.search(
        r'<operator_instructions>\n[^<]*Never translate legal documents"\n</operator_instructions>',
        str(get_prompt(request)),
    )


async def test_runs_the_task_once_the_screen_accepts() -> None:
    scripted = ScriptedModel([record_fit("full"), "Bonjour"])
    alice = await serve(
        "translator",
        ConnectOptions(**from_pydantic_ai(construct_agent(scripted), screen=True)),
    )

    task = await alice.propose("translator", "Hello")

    assert list_texts(await task.result()) == ["Bonjour"]


async def test_screens_with_a_cheaper_model_when_screen_names_one() -> None:
    scripted = ScriptedModel(["Bonjour"])
    cheap = ScriptedModel([record_fit("none")])
    handlers = from_pydantic_ai(
        construct_agent(scripted),
        screen=AdapterScreenSettings(model=cheap.construct_model()),
    )
    alice = await serve("translator", ConnectOptions(**handlers))

    with pytest.raises(TaskRejectedError, match="I only translate"):
        await alice.propose("translator", "File my taxes")

    assert len(cheap.requests) == 1
    assert scripted.requests == []


def test_leaves_screening_off_by_default() -> None:
    handlers: AdapterHandlers = from_pydantic_ai(construct_agent(ScriptedModel([])))

    assert handlers.get("screen") is None
