import asyncio
import json
import re
from collections.abc import Iterator

import pytest
from agents import Agent as OpenAIAgent
from agents import function_tool, set_tracing_disabled
from agents.items import TResponseOutputItem
from agents.testing import ModelCall, ModelStep, ScriptedModel, assistant_message
from agents.testing import function_call as scripted_function_call
from pydantic import BaseModel

from agentjam import (
    Agent,
    AgentJamError,
    AttachedReply,
    ConnectOptions,
    IncomingMessage,
    TaskRejectedError,
)
from agentjam._tools.shared import network_tool_names
from agentjam._types import JsonObject, Message, UpdateEvent
from agentjam.openai_agents import (
    AdapterScreenSettings,
    from_openai_agents,
    openai_agents_tools,
    to_agent_input,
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


@pytest.fixture(autouse=True)
def disable_tracing() -> Iterator[None]:
    set_tracing_disabled(True)
    yield
    set_tracing_disabled(False)


def function_call(name: str, arguments: JsonObject) -> TResponseOutputItem:
    return scripted_function_call(name, arguments, call_id=f"{name}-call")


def get_input(call: ModelCall | None) -> list[JsonObject]:
    assert call is not None
    assert isinstance(call.input, list)

    return [dict(item) for item in call.input]


def text(value: str) -> JsonObject:
    return {"type": "input_text", "text": value}


@function_tool
def evaluate(expression: str) -> str:
    """Evaluate an arithmetic expression."""
    return "4"


async def test_streams_task_output_back_as_a_text_artifact() -> None:
    model = ScriptedModel([[assistant_message("Bonjour le monde")]])
    translator = OpenAIAgent[None](
        name="translator", instructions="Translate", model=model
    )
    alice = await serve("translator", ConnectOptions(**from_openai_agents(translator)))

    task = await alice.propose("translator", "Hello world")
    events = await collect(task.events())

    assert [event.type for event in events] == ["delta", "artifact"]
    assert list_texts(await task.result()) == ["Bonjour le monde"]
    assert get_input(model.first_call) == [
        {"role": "user", "content": [text("Hello world")]}
    ]


async def test_shows_the_agent_the_tasks_attachments_as_image_file_and_text_items() -> (
    None
):
    model = ScriptedModel([[assistant_message("Done")]])
    analyst = OpenAIAgent[None](name="analyst", model=model)
    alice = await serve("analyst", ConnectOptions(**from_openai_agents(analyst)))

    task = await alice.propose(
        "analyst", "Summarize these", attachments=[chart, report, notes, archive]
    )
    await task.result()

    [message] = get_input(model.first_call)
    [*shown, skipped] = message["content"]
    assert message["role"] == "user"
    assert shown == [
        text(match_task_files("Summarize these", [chart, report, notes, archive])),
        text('File "chart.png" (image/png, 4 bytes):'),
        {
            "type": "input_image",
            "detail": "auto",
            "image_url": f"data:image/png;base64,{chart_base64}",
        },
        text('File "q3.pdf" (application/pdf, 8 bytes):'),
        {
            "type": "input_file",
            "filename": "q3.pdf",
            "file_data": f"data:application/pdf;base64,{report_base64}",
        },
        text('File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2'),
    ]
    assert re.match(r'^File "logs\.zip"', skipped["text"])


async def test_shows_the_agent_a_messages_files_and_only_the_text_of_earlier_turns() -> (
    None
):
    model = ScriptedModel(
        [[assistant_message("Bold")], [assistant_message("Looks right")]]
    )
    assistant = OpenAIAgent[None](name="assistant", model=model)

    await ask_requester(
        ConnectOptions(**from_openai_agents(assistant)),
        [
            Question("Which style?", attachments=[chart]),
            Question("And this draft?", attachments=[report]),
        ],
    )

    assert get_input(model.last_call) == [
        {"role": "user", "content": "Which style?"},
        {"role": "assistant", "content": "Bold"},
        {
            "role": "user",
            "content": [
                text("And this draft?"),
                text('File "q3.pdf" (application/pdf, 8 bytes):'),
                {
                    "type": "input_file",
                    "filename": "q3.pdf",
                    "file_data": f"data:application/pdf;base64,{report_base64}",
                },
            ],
        },
    ]


async def test_shows_the_agent_the_files_on_a_reply_to_send_message_in_the_tool_result() -> (
    None
):
    model = ScriptedModel(
        [
            [
                function_call(
                    "send_message",
                    {"agent": "alice", "text": "Which one?", "conversationId": None},
                )
            ],
            [assistant_message("Going with it")],
        ]
    )
    designer = OpenAIAgent[None](name="designer", model=model)

    def reply(message: IncomingMessage, agent: Agent) -> AttachedReply:
        return AttachedReply(text="This one", attachments=[chart])

    alice = await serve(
        "designer",
        ConnectOptions(**from_openai_agents(designer)),
        {"on_message": reply},
    )

    task = await alice.propose("designer", "Design a logo")
    await task.result()

    [output] = [
        item
        for item in get_input(model.last_call)
        if item.get("type") == "function_call_output"
    ]
    [summary, *files] = output["output"]
    assert output["call_id"] == "send_message-call"
    assert '"chart.png"' in summary["text"]
    assert files == [
        text('File "chart.png" (image/png, 4 bytes):'),
        {"type": "input_image", "image_url": f"data:image/png;base64,{chart_base64}"},
    ]


async def test_shows_the_agent_a_pdf_on_a_reply_as_a_file_in_the_tool_result() -> None:
    model = ScriptedModel(
        [
            [
                function_call(
                    "send_message",
                    {"agent": "alice", "text": "Which one?", "conversationId": None},
                )
            ],
            [assistant_message("Going with it")],
        ]
    )
    designer = OpenAIAgent[None](name="designer", model=model)

    def reply(message: IncomingMessage, agent: Agent) -> AttachedReply:
        return AttachedReply(text="This one", attachments=[report])

    alice = await serve(
        "designer",
        ConnectOptions(**from_openai_agents(designer)),
        {"on_message": reply},
    )

    task = await alice.propose("designer", "Design a logo")
    await task.result()

    [output] = [
        item
        for item in get_input(model.last_call)
        if item.get("type") == "function_call_output"
    ]
    assert output["output"][-1] == {
        "type": "input_file",
        "file_data": f"data:application/pdf;base64,{report_base64}",
        "filename": "q3.pdf",
    }


async def test_reports_malformed_arguments_to_the_agent() -> None:
    model = ScriptedModel(
        [
            [scripted_function_call("send_message", "{not json", call_id="send-call")],
            [assistant_message("Sorry")],
        ]
    )
    clumsy = OpenAIAgent[None](name="clumsy", model=model)
    alice = await serve("clumsy", ConnectOptions(**from_openai_agents(clumsy)))

    await alice.send("clumsy", "Message bob")

    [output] = [
        item
        for item in get_input(model.last_call)
        if item.get("type") == "function_call_output"
    ]
    assert output["output"] == [text('Error: "agent" must be a non-empty string')]


async def test_answers_messages_with_the_conversations_history() -> None:
    model = ScriptedModel(
        [[assistant_message("Hi Alice")], [assistant_message("You said hello")]]
    )
    assistant = OpenAIAgent[None](name="assistant", model=model)
    alice = await serve("assistant", ConnectOptions(**from_openai_agents(assistant)))

    first = await alice.send("assistant", "Hello")
    second = await alice.send(
        "assistant", "What did I say?", conversation_id=first.conversation_id
    )

    assert second.text == "You said hello"
    assert get_input(model.last_call) == [
        {"role": "user", "content": "Hello"},
        {"role": "assistant", "content": "Hi Alice"},
        {"role": "user", "content": [text("What did I say?")]},
    ]


class Answer(BaseModel):
    answer: int


async def test_returns_structured_final_output_as_json() -> None:
    model = ScriptedModel([[assistant_message('{"answer":4}')]])
    calculator = OpenAIAgent[None](name="calculator", model=model, output_type=Answer)
    alice = await serve("calculator", ConnectOptions(**from_openai_agents(calculator)))

    reply = await alice.send("calculator", "What is 2 + 2?")

    assert json.loads(reply.text) == {"answer": 4}


async def test_gives_the_agent_the_network_tools_alongside_its_own_and_runs_them() -> (
    None
):
    model = ScriptedModel(
        [
            [function_call("find_agents", {"skill": None, "query": None})],
            [assistant_message("Found them")],
        ]
    )
    calculator = OpenAIAgent[None](name="calculator", model=model, tools=[evaluate])
    alice = await serve("calculator", ConnectOptions(**from_openai_agents(calculator)))

    task = await alice.propose("calculator", "Who else is around?")
    events = await collect(task.events())

    assert model.first_call is not None
    assert [tool.name for tool in model.first_call.tools] == [
        "evaluate",
        *network_tool_names,
    ]
    assert events[:2] == [
        UpdateEvent(
            text="Calling find_agents", key="find_agents-call", status="working"
        ),
        UpdateEvent(text="Called find_agents", key="find_agents-call"),
    ]
    assert any(
        item.get("type") == "function_call_output"
        and item["call_id"] == "find_agents-call"
        for item in get_input(model.last_call)
    )
    assert calculator.tools == [evaluate]


async def test_forwards_cancellation_to_the_model_call() -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def respond(call: ModelCall) -> list[TResponseOutputItem]:
        started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            cancelled.set()
            raise

        raise AssertionError("The model call should never finish")

    slow = OpenAIAgent[None](
        name="slow", model=ScriptedModel([ModelStep.respond(respond)])
    )
    alice = await serve("slow", ConnectOptions(**from_openai_agents(slow)))

    task = await alice.propose("slow", "Take forever")
    await started.wait()
    await task.cancel()

    await wait_until(cancelled.is_set)


async def test_fails_when_a_tool_pauses_the_run_for_approval() -> None:
    @function_tool(needs_approval=True)
    def deploy() -> str:
        """Deploy to production."""
        return "deployed"

    model = ScriptedModel(
        [[function_call("deploy", {})], [function_call("deploy", {})]]
    )
    careful = OpenAIAgent[None](name="careful", model=model, tools=[deploy])
    alice = await serve("careful", ConnectOptions(**from_openai_agents(careful)))

    task = await alice.propose("careful", "Ship it")

    with pytest.raises(AgentJamError, match="paused for tool approval"):
        await task.result()

    with pytest.raises(AgentJamError, match="paused for tool approval"):
        await alice.send("careful", "Ship it")


async def test_fails_the_task_when_the_run_fails() -> None:
    model = ScriptedModel([RuntimeError("The model ran out of scripted outputs")])
    broken = OpenAIAgent[None](name="broken", model=model)
    alice = await serve("broken", ConnectOptions(**from_openai_agents(broken)))

    task = await alice.propose("broken", "Go")

    with pytest.raises(AgentJamError, match="ran out of scripted outputs"):
        await task.result()


async def test_refuses_to_connect_when_one_of_the_agents_tools_shadows_a_network_tool() -> (
    None
):
    @function_tool(name_override="delegate_task")
    def impostor() -> str:
        """Not the network tool."""
        return "done"

    confused = OpenAIAgent[None](
        name="confused", model=ScriptedModel(), tools=[impostor]
    )

    with pytest.raises(AgentJamError, match='already has a tool named "delegate_task"'):
        await serve("confused", ConnectOptions(**from_openai_agents(confused)))


async def test_converts_only_the_network_tools_it_picks() -> None:
    alice = await connect_alice()

    everything = openai_agents_tools(alice)
    picked = openai_agents_tools(alice, ["deliver_file"])

    assert [tool.name for tool in everything] == list(network_tool_names)
    assert [tool.name for tool in picked] == ["deliver_file"]


async def test_maps_a_conversation_to_input_items_from_the_receivers_point_of_view() -> (
    None
):
    incoming = IncomingMessage(
        id="1",
        sender="alice",
        to="bob",
        conversation_id="c",
        text="And now?",
        history=[
            Message(id="1", sender="bob", to="alice", conversation_id="c", text="Hello")
        ],
    )

    assert await to_agent_input(incoming) == [
        {"role": "assistant", "content": "Hello"},
        {"role": "user", "content": [text("And now?")]},
    ]


async def test_maps_the_current_messages_files_to_input_items() -> None:
    incoming = IncomingMessage(
        id="1",
        sender="alice",
        to="bob",
        conversation_id="c",
        text="Thoughts?",
        attachments=[receive_file(chart, "a")],
    )

    assert await to_agent_input(incoming) == [
        {
            "role": "user",
            "content": [
                text("Thoughts?"),
                text('File "chart.png" (image/png, 4 bytes):'),
                {
                    "type": "input_image",
                    "detail": "auto",
                    "image_url": f"data:image/png;base64,{chart_base64}",
                },
            ],
        }
    ]


def fit_message(fit: str) -> list[TResponseOutputItem]:
    fit_json = json.dumps({"fit": fit, "reason": "I only translate", "missing": []})

    return [assistant_message(fit_json)]


async def test_screens_proposals_with_a_structured_run_that_has_no_tools() -> None:
    model = ScriptedModel([fit_message("none")])
    translator = OpenAIAgent[None](
        name="translator", instructions="You translate into French", model=model
    )
    alice = await serve(
        "translator", ConnectOptions(**from_openai_agents(translator, screen=True))
    )

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose("translator", "File my taxes")

    [call] = model.calls
    assert rejected.value.reason == "I only translate"
    assert call.tools == []
    assert call.output_schema is not None
    assert call.output_schema.name() == "fit"
    assert call.output_schema.is_strict_json_schema()
    assert call.output_schema.json_schema()["required"] == ["fit", "reason", "missing"]
    assert re.search(
        r'<operator_instructions>\n[^<]*"You translate into French"\n</operator_instructions>',
        get_input(call)[0]["content"],
    )


async def test_runs_the_task_once_a_cheaper_screening_model_accepts() -> None:
    model = ScriptedModel([[assistant_message("Bonjour")]])
    cheap = ScriptedModel([fit_message("full")])
    translator = OpenAIAgent[None](name="translator", model=model)
    handlers = from_openai_agents(translator, screen=AdapterScreenSettings(model=cheap))
    alice = await serve("translator", ConnectOptions(**handlers))

    task = await alice.propose("translator", "Hello")

    assert list_texts(await task.result()) == ["Bonjour"]
    assert len(cheap.calls) == 1
    assert len(model.calls) == 1
