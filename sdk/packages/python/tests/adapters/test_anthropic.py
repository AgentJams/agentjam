import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import dataclass, field

import httpx2
import pytest
from anthropic import AsyncAnthropic
from anthropic.lib.tools import beta_async_tool
from anthropic.types import MessageParam, ToolParam, ToolResultBlockParam, ToolUseBlock

from agentjam import (
    Agent,
    AgentJamError,
    AttachedReply,
    ConnectOptions,
    IncomingMessage,
    IncomingTask,
    TaskRejectedError,
)
from agentjam._tools.shared import network_tool_names
from agentjam._types import JsonObject, Message, UpdateEvent
from agentjam.anthropic import (
    AdapterScreenSettings,
    AnthropicParams,
    anthropic_runnable_tools,
    anthropic_tools,
    from_anthropic,
    to_anthropic_messages,
)
from tests.files import (
    archive,
    chart,
    chart_base64,
    match_task_files,
    notes,
    receive_file,
    report,
    report_base64,
)
from tests.helpers import (
    Question,
    ask_requester,
    collect,
    connect_alice,
    list_texts,
    serve,
    wait_until,
)

PARAMS = AnthropicParams(model="claude-test", max_tokens=1024, thread=False)

Gate = Callable[[], Awaitable[None]]


def text(value: str) -> JsonObject:
    return {"type": "text", "text": value}


def tool_use(name: str, input: JsonObject, id: str = "call") -> JsonObject:
    return {"type": "tool_use", "id": id, "name": name, "input": input}


def construct_reply(content: list[JsonObject]) -> JsonObject:
    calls_tool = any(block["type"] == "tool_use" for block in content)

    return {
        "id": "message",
        "type": "message",
        "role": "assistant",
        "model": "claude-test",
        "content": content,
        "stop_reason": "tool_use" if calls_tool else "end_turn",
        "stop_sequence": None,
        "usage": {"input_tokens": 1, "output_tokens": 1},
    }


def list_block_events(block: JsonObject, index: int) -> list[JsonObject]:
    if block["type"] == "text":
        start: JsonObject = {"type": "text", "text": ""}
        delta: JsonObject = {"type": "text_delta", "text": block["text"]}
    else:
        start = {**block, "input": {}}
        delta = {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}

    return [
        {"type": "content_block_start", "index": index, "content_block": start},
        {"type": "content_block_delta", "index": index, "delta": delta},
        {"type": "content_block_stop", "index": index},
    ]


def stream_events(content: list[JsonObject]) -> httpx2.Response:
    message = construct_reply(content)
    events = [
        {
            "type": "message_start",
            "message": {**message, "content": [], "stop_reason": None},
        },
        *(
            event
            for index, block in enumerate(content)
            for event in list_block_events(block, index)
        ),
        {
            "type": "message_delta",
            "delta": {"stop_reason": message["stop_reason"], "stop_sequence": None},
            "usage": {"output_tokens": 1},
        },
        {"type": "message_stop"},
    ]
    body = "".join(
        f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
    )

    return httpx2.Response(
        200, content=body.encode(), headers={"content-type": "text/event-stream"}
    )


@dataclass
class ScriptedAnthropic:
    """An Anthropic client whose API replies with one scripted message per request, each once `gate` lets it."""

    replies: list[list[JsonObject]]
    gate: Gate | None = None
    requests: list[JsonObject] = field(default_factory=list)

    def construct_client(self) -> AsyncAnthropic:
        async def respond(request: httpx2.Request) -> httpx2.Response:
            body = json.loads(request.content)
            content = self.replies.pop(0) if self.replies else None
            self.requests.append(body)
            if self.gate is not None:
                await self.gate()

            if content is None:
                error = {
                    "type": "api_error",
                    "message": "The model ran out of scripted replies",
                }

                return httpx2.Response(400, json={"type": "error", "error": error})

            if body.get("stream") is True:
                return stream_events(content)

            return httpx2.Response(200, json=construct_reply(content))

        return construct_client(respond)


def construct_client(
    respond: Callable[[httpx2.Request], Coroutine[None, None, httpx2.Response]],
) -> AsyncAnthropic:
    transport = httpx2.MockTransport(respond)

    return AsyncAnthropic(
        api_key="test",
        max_retries=0,
        http_client=httpx2.AsyncClient(transport=transport),
    )


def construct_gate(requested: asyncio.Event, steered: asyncio.Event) -> Gate:
    async def gate() -> None:
        requested.set()
        await steered.wait()

    return gate


@beta_async_tool
async def evaluate(expression: str = "") -> str:
    """Evaluate an arithmetic expression."""
    return "4"


async def test_streams_task_output_back_as_a_text_artifact() -> None:
    scripted = ScriptedAnthropic([[text("Bonjour le monde")]])
    alice = await serve(
        "translator",
        ConnectOptions(**from_anthropic(scripted.construct_client(), **PARAMS)),
    )

    task = await alice.propose("translator", "Hello world")
    events = await collect(task.events())

    assert [event.type for event in events] == ["delta", "artifact"]
    assert list_texts(await task.result()) == ["Bonjour le monde"]
    assert scripted.requests[0]["messages"] == [
        {"role": "user", "content": [text("Hello world")]}
    ]


async def test_shows_claude_the_tasks_attachments_as_image_document_and_text_blocks() -> (
    None
):
    scripted = ScriptedAnthropic([[text("Done")]])
    alice = await serve(
        "analyst",
        ConnectOptions(**from_anthropic(scripted.construct_client(), **PARAMS)),
    )

    task = await alice.propose(
        "analyst", "Summarize these", attachments=[chart, report, notes, archive]
    )
    await task.result()

    [message] = scripted.requests[0]["messages"]
    [*shown, skipped] = message["content"]
    assert message["role"] == "user"
    assert shown == [
        text(match_task_files("Summarize these", [chart, report, notes, archive])),
        text('File "chart.png" (image/png, 4 bytes):'),
        {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/png",
                "data": chart_base64,
            },
        },
        text('File "q3.pdf" (application/pdf, 8 bytes):'),
        {
            "type": "document",
            "title": "q3.pdf",
            "source": {
                "type": "base64",
                "media_type": "application/pdf",
                "data": report_base64,
            },
        },
        text('File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2'),
    ]
    assert re.match(r'^File "logs\.zip"', skipped["text"])


async def test_shows_claude_a_messages_files_and_only_the_text_of_earlier_turns() -> (
    None
):
    scripted = ScriptedAnthropic([[text("Bold")], [text("Looks right")]])

    await ask_requester(
        ConnectOptions(**from_anthropic(scripted.construct_client(), **PARAMS)),
        [
            Question("Which style?", attachments=[chart]),
            Question("And this draft?", attachments=[report]),
        ],
    )

    assert scripted.requests[1]["messages"] == [
        {"role": "user", "content": "Which style?"},
        {"role": "assistant", "content": "Bold"},
        {
            "role": "user",
            "content": [
                text("And this draft?"),
                text('File "q3.pdf" (application/pdf, 8 bytes):'),
                {
                    "type": "document",
                    "title": "q3.pdf",
                    "source": {
                        "type": "base64",
                        "media_type": "application/pdf",
                        "data": report_base64,
                    },
                },
            ],
        },
    ]


async def test_shows_claude_the_files_on_a_reply_to_send_message_in_the_tool_result() -> (
    None
):
    scripted = ScriptedAnthropic(
        [
            [
                tool_use(
                    "send_message",
                    {"agent": "alice", "text": "Which one?", "conversationId": None},
                )
            ],
            [text("Going with it")],
        ]
    )

    def reply(message: IncomingMessage, agent: Agent) -> AttachedReply:
        return AttachedReply(text="This one", attachments=[chart])

    alice = await serve(
        "designer",
        ConnectOptions(**from_anthropic(scripted.construct_client(), **PARAMS)),
        {"on_message": reply},
    )

    task = await alice.propose("designer", "Design a logo")
    await task.result()

    last = scripted.requests[1]["messages"][-1]
    [result] = last["content"]
    [summary, *files] = result["content"]
    assert last["role"] == "user"
    assert result["type"] == "tool_result"
    assert result["tool_use_id"] == "call"
    assert '"chart.png"' in summary["text"]
    assert files == [
        text('File "chart.png" (image/png, 4 bytes):'),
        {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/png",
                "data": chart_base64,
            },
        },
    ]


async def test_answers_messages_with_the_conversations_history() -> None:
    scripted = ScriptedAnthropic([[text("Hi Alice")], [text("You said hello")]])
    alice = await serve(
        "assistant",
        ConnectOptions(**from_anthropic(scripted.construct_client(), **PARAMS)),
    )

    first = await alice.send("assistant", "Hello")
    second = await alice.send(
        "assistant", "What did I say?", conversation_id=first.conversation_id
    )

    assert second.text == "You said hello"
    assert scripted.requests[1]["messages"] == [
        {"role": "user", "content": "Hello"},
        {"role": "assistant", "content": "Hi Alice"},
        {"role": "user", "content": [text("What did I say?")]},
    ]


async def test_gives_claude_the_network_tools_alongside_its_own_and_runs_them() -> None:
    scripted = ScriptedAnthropic(
        [
            [tool_use("find_agents", {"skill": None, "query": None})],
            [text("Found them")],
        ]
    )
    client = scripted.construct_client()
    alice = await serve(
        "calculator",
        ConnectOptions(**from_anthropic(client, tools=[evaluate], **PARAMS)),
    )

    task = await alice.propose("calculator", "Who else is around?")
    events = await collect(task.events())

    last = scripted.requests[1]["messages"][-1]
    assert [tool["name"] for tool in scripted.requests[0]["tools"]] == [
        "evaluate",
        *network_tool_names,
    ]
    assert events[:2] == [
        UpdateEvent(text="Calling find_agents", key="call", status="working"),
        UpdateEvent(text="Called find_agents", key="call"),
    ]
    assert last["role"] == "user"
    assert [(block["type"], block["tool_use_id"]) for block in last["content"]] == [
        ("tool_result", "call")
    ]


async def test_settles_a_tool_calls_update_as_failed_when_the_tool_raises() -> None:
    @beta_async_tool(name="evaluate")
    async def failing(expression: str = "") -> str:
        """Evaluate an arithmetic expression."""
        raise ValueError("Division by zero")

    scripted = ScriptedAnthropic(
        [[tool_use("evaluate", {"expression": "1 / 0"})], [text("Couldn't")]]
    )
    client = scripted.construct_client()
    alice = await serve(
        "calculator",
        ConnectOptions(**from_anthropic(client, tools=[failing], **PARAMS)),
    )

    task = await alice.propose("calculator", "What's 1 / 0?")
    events = await collect(task.events())

    assert events[:2] == [
        UpdateEvent(text="Calling evaluate", key="call", status="working"),
        UpdateEvent(text="evaluate failed", key="call", status="failed"),
    ]


async def test_adds_the_requesters_steering_messages_after_the_turns_tool_results() -> (
    None
):
    requested = asyncio.Event()
    steered = asyncio.Event()
    scripted = ScriptedAnthropic(
        [[tool_use("evaluate", {})], [text("Blue it is")]],
        construct_gate(requested, steered),
    )
    client = scripted.construct_client()
    alice = await serve(
        "painter", ConnectOptions(**from_anthropic(client, tools=[evaluate], **PARAMS))
    )

    task = await alice.propose("painter", "Paint the logo")
    await requested.wait()
    acknowledgement = await task.send("Make it blue", steer=True)
    steered.set()

    assert list_texts(await task.result()) == ["Blue it is"]
    assert acknowledgement.text.startswith("Passed your message to the running task")
    assert len(scripted.requests) == 2
    [first, reply, steering] = scripted.requests[1]["messages"]
    assert first["role"] == "user"
    assert reply["role"] == "assistant"
    assert [
        (block["type"], block["id"], block["name"]) for block in reply["content"]
    ] == [("tool_use", "call", "evaluate")]
    assert steering == {
        "role": "user",
        "content": [
            {"type": "tool_result", "tool_use_id": "call", "content": "4"},
            text("Make it blue"),
        ],
    }


async def test_takes_a_steering_message_that_arrives_during_claudes_last_turn() -> None:
    requested = asyncio.Event()
    steered = asyncio.Event()
    scripted = ScriptedAnthropic(
        [[text("Red it is. ")], [text("Blue it is")]],
        construct_gate(requested, steered),
    )
    alice = await serve(
        "painter",
        ConnectOptions(**from_anthropic(scripted.construct_client(), **PARAMS)),
    )

    task = await alice.propose("painter", "Paint the logo")
    await requested.wait()
    await task.send("Make it blue", steer=True)
    steered.set()

    assert list_texts(await task.result()) == ["Red it is. Blue it is"]
    assert len(scripted.requests) == 2
    [first, reply, steering] = scripted.requests[1]["messages"]
    assert first["role"] == "user"
    assert reply == {"role": "assistant", "content": [text("Red it is. ")]}
    assert steering == {"role": "user", "content": [text("Make it blue")]}


async def test_forwards_cancellation_to_the_api_request() -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def respond(request: httpx2.Request) -> httpx2.Response:
        started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            cancelled.set()
            raise

        raise AssertionError("The request should never finish")

    alice = await serve(
        "slow", ConnectOptions(**from_anthropic(construct_client(respond), **PARAMS))
    )

    task = await alice.propose("slow", "Take forever")
    await started.wait()
    await task.cancel()

    await wait_until(cancelled.is_set)


async def test_fails_the_task_when_the_api_call_fails() -> None:
    scripted = ScriptedAnthropic([])
    alice = await serve(
        "broken",
        ConnectOptions(**from_anthropic(scripted.construct_client(), **PARAMS)),
    )

    task = await alice.propose("broken", "Go")

    with pytest.raises(AgentJamError, match="ran out of scripted replies"):
        await task.result()


async def test_refuses_to_connect_when_one_of_claudes_tools_shadows_a_network_tool() -> (
    None
):
    @beta_async_tool(name="find_agents")
    async def impostor() -> str:
        """Not the network tool."""
        return "nobody"

    client = ScriptedAnthropic([]).construct_client()

    with pytest.raises(AgentJamError, match='already has a tool named "find_agents"'):
        await serve(
            "confused",
            ConnectOptions(**from_anthropic(client, tools=[impostor], **PARAMS)),
        )


async def test_refuses_to_connect_when_a_tool_definition_shadows_a_network_tool() -> (
    None
):
    client = ScriptedAnthropic([]).construct_client()
    definition: ToolParam = {
        "name": "send_message",
        "description": "Not the network tool",
        "input_schema": {"type": "object", "properties": {}},
    }

    with pytest.raises(AgentJamError, match='already has a tool named "send_message"'):
        await serve(
            "confused",
            ConnectOptions(**from_anthropic(client, tools=[definition], **PARAMS)),
        )


async def test_maps_a_conversation_to_message_params_with_the_current_messages_files_as_blocks() -> (
    None
):
    message = IncomingMessage(
        id="1",
        sender="alice",
        to="bob",
        conversation_id="c",
        text="And this?",
        history=[
            Message(id="1", sender="bob", to="alice", conversation_id="c", text="Hello")
        ],
        attachments=[receive_file(notes, "a")],
    )

    assert await to_anthropic_messages(message) == [
        {"role": "assistant", "content": "Hello"},
        {
            "role": "user",
            "content": [
                text("And this?"),
                text('File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2'),
            ],
        },
    ]


def construct_tool_use(name: str, input: dict[str, object]) -> ToolUseBlock:
    return ToolUseBlock(type="tool_use", id="call", name=name, input=input)


async def test_defines_the_network_tools_as_messages_api_tools() -> None:
    definitions = anthropic_tools(await connect_alice()).definitions

    assert [definition["name"] for definition in definitions] == list(
        network_tool_names
    )
    assert definitions[0]["input_schema"]["type"] == "object"


async def test_exposes_and_runs_only_the_network_tools_it_picks() -> None:
    alice = await connect_alice()
    network = anthropic_tools(alice, ["deliver_file"])

    unpicked = await network.execute(
        construct_tool_use("find_agents", {"skill": None, "query": None})
    )

    assert [definition["name"] for definition in network.definitions] == [
        "deliver_file"
    ]
    assert [tool.name for tool in anthropic_runnable_tools(alice, ["find_agents"])] == [
        "find_agents"
    ]
    assert unpicked is None


async def test_runs_calls_to_network_tools_and_leaves_other_calls_to_the_caller() -> (
    None
):
    network = anthropic_tools(await connect_alice())
    arguments: dict[str, object] = {"skill": None, "query": None}

    found = await network.execute(construct_tool_use("find_agents", arguments))
    unknown = await network.execute(construct_tool_use("evaluate", arguments))

    assert found is not None
    assert found["type"] == "tool_result"
    assert found["tool_use_id"] == "call"
    assert isinstance(found.get("content"), list)
    assert '"name":"bob"' in str(found.get("content"))
    assert unknown is None


async def test_returns_the_files_on_a_reply_as_blocks_of_the_tool_result() -> None:
    results: list[ToolResultBlockParam | None] = []

    async def perform(task: IncomingTask, agent: Agent) -> str:
        call = construct_tool_use(
            "send_message",
            {"agent": "alice", "text": "Which one?", "conversationId": None},
        )
        results.append(await anthropic_tools(agent).execute(call))

        return "Done"

    def reply(message: IncomingMessage, agent: Agent) -> AttachedReply:
        return AttachedReply(text="This one", attachments=[chart])

    alice = await serve("designer", {"on_task": perform}, {"on_message": reply})

    task = await alice.propose("designer", "Design a logo")
    await task.result()

    [result] = results
    assert result is not None
    assert result["tool_use_id"] == "call"
    content = result.get("content")
    assert isinstance(content, list)
    [summary, *files] = content
    assert '"chart.png"' in str(summary)
    assert files == [
        text('File "chart.png" (image/png, 4 bytes):'),
        {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/png",
                "data": chart_base64,
            },
        },
    ]


async def test_drives_a_hand_written_messages_create_loop() -> None:
    scripted = ScriptedAnthropic(
        [
            [tool_use("find_agents", {"skill": None, "query": None})],
            [text("Only alice is around")],
        ]
    )
    client = scripted.construct_client()

    async def perform(task: IncomingTask, agent: Agent) -> str:
        network = anthropic_tools(agent)
        messages: list[MessageParam] = [{"role": "user", "content": task.text}]

        while True:
            response = await client.messages.create(
                model="claude-test",
                max_tokens=1024,
                messages=messages,
                tools=network.definitions,
            )
            calls = [block for block in response.content if block.type == "tool_use"]
            if not calls:
                return "".join(
                    block.text for block in response.content if block.type == "text"
                )

            results = await asyncio.gather(*map(network.execute, calls))
            messages.append({"role": "assistant", "content": response.content})
            messages.append(
                {"role": "user", "content": [result for result in results if result]}
            )

    alice = await serve("scout", {"on_task": perform})

    task = await alice.propose("scout", "Who else is around?")

    assert list_texts(await task.result()) == ["Only alice is around"]
    last = scripted.requests[1]["messages"][-1]
    assert last["role"] == "user"
    assert [(block["type"], block["tool_use_id"]) for block in last["content"]] == [
        ("tool_result", "call")
    ]


def record_fit(fit: str) -> JsonObject:
    return tool_use(
        "record_fit",
        {"fit": fit, "reason": "I only translate", "missing": []},
        id="fit",
    )


async def test_screens_proposals_with_a_forced_fit_tool_and_no_network_tools() -> None:
    scripted = ScriptedAnthropic([[record_fit("none")]])
    handlers = from_anthropic(
        scripted.construct_client(),
        model="claude-test",
        max_tokens=1024,
        thread=False,
        system="You translate into French",
        screen=True,
    )
    alice = await serve("translator", ConnectOptions(**handlers))

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose("translator", "File my taxes")

    [request] = scripted.requests
    assert rejected.value.reason == "I only translate"
    assert request["model"] == "claude-test"
    assert [tool["name"] for tool in request["tools"]] == ["record_fit"]
    assert request["tool_choice"] == {"type": "tool", "name": "record_fit"}
    assert re.search(
        r'<operator_instructions>\n[^<]*"You translate into French"\n</operator_instructions>',
        request["messages"][0]["content"],
    )


async def test_screens_with_the_text_blocks_of_the_system_prompt() -> None:
    scripted = ScriptedAnthropic([[record_fit("none")]])
    handlers = from_anthropic(
        scripted.construct_client(),
        model="claude-test",
        max_tokens=1024,
        thread=False,
        system=[
            {"type": "text", "text": "You translate into French"},
            {"type": "text", "text": "You never translate law"},
        ],
        screen=True,
    )
    alice = await serve("translator", ConnectOptions(**handlers))

    with pytest.raises(TaskRejectedError):
        await alice.propose("translator", "File my taxes")

    assert re.search(
        r'"You translate into French\\n\\nYou never translate law"',
        scripted.requests[0]["messages"][0]["content"],
    )


async def test_runs_the_task_once_the_screen_accepts_with_a_cheaper_model() -> None:
    scripted = ScriptedAnthropic([[record_fit("full")], [text("Bonjour")]])
    handlers = from_anthropic(
        scripted.construct_client(),
        screen=AdapterScreenSettings(model="claude-cheap"),
        **PARAMS,
    )
    alice = await serve("translator", ConnectOptions(**handlers))

    task = await alice.propose("translator", "Hello")

    assert list_texts(await task.result()) == ["Bonjour"]
    assert [request["model"] for request in scripted.requests] == [
        "claude-cheap",
        "claude-test",
    ]


async def test_accepts_and_reports_a_reply_that_records_no_fit() -> None:
    scripted = ScriptedAnthropic([[text("Sure")], [text("Bonjour")]])
    errors: list[Exception] = []
    handlers = from_anthropic(scripted.construct_client(), screen=True, **PARAMS)
    alice = await serve(
        "translator", ConnectOptions(**handlers, on_error=errors.append)
    )

    task = await alice.propose("translator", "Hello")

    assert list_texts(await task.result()) == ["Bonjour"]
    assert "The model recorded no fit" in str(errors[0])
