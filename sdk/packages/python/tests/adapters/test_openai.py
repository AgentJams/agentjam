import asyncio
import json
import re
from dataclasses import dataclass, field

import httpx2
from openai import AsyncOpenAI
from openai.types.responses import ResponseFunctionToolCall, ResponseInputItemParam
from openai.types.responses.response_input_item_param import FunctionCallOutput

from agentjam import Agent, AttachedReply, IncomingMessage, IncomingTask
from agentjam._tools.shared import network_tool_names
from agentjam._types import JsonObject, Message
from agentjam.openai import openai_tools, to_responses_input
from tests.files import (
    archive,
    chart,
    chart_base64,
    notes,
    receive_file,
    report,
    report_base64,
)
from tests.helpers import connect_alice, serve


def function_call(name: str, arguments: str) -> ResponseFunctionToolCall:
    return ResponseFunctionToolCall(
        type="function_call",
        id=f"{name}-item",
        call_id=f"{name}-call",
        name=name,
        arguments=arguments,
    )


def message(text: str) -> JsonObject:
    return {
        "type": "message",
        "id": "message",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text, "annotations": []}],
    }


@dataclass
class ScriptedOpenAI:
    """An OpenAI client whose Responses API replies with one scripted output per request."""

    outputs: list[list[JsonObject]]
    requests: list[JsonObject] = field(default_factory=list)

    def construct_client(self) -> AsyncOpenAI:
        def respond(request: httpx2.Request) -> httpx2.Response:
            self.requests.append(json.loads(request.content))
            output = self.outputs.pop(0) if self.outputs else []

            return httpx2.Response(
                200,
                json={
                    "id": "response",
                    "object": "response",
                    "created_at": 0,
                    "model": "gpt-test",
                    "status": "completed",
                    "output": output,
                },
            )

        transport = httpx2.MockTransport(respond)

        return AsyncOpenAI(
            api_key="test",
            max_retries=0,
            http_client=httpx2.AsyncClient(transport=transport),
        )


async def test_defines_the_network_tools_as_strict_responses_api_functions() -> None:
    definitions = openai_tools(await connect_alice()).definitions

    assert [definition["name"] for definition in definitions] == list(
        network_tool_names
    )
    assert definitions[0]["type"] == "function"
    assert definitions[0].get("strict") is True


async def test_exposes_and_runs_only_the_network_tools_it_picks() -> None:
    network = openai_tools(await connect_alice(), ["deliver_file"])

    unpicked = await network.execute(
        function_call("find_agents", '{"skill":null,"query":null}')
    )

    assert [definition["name"] for definition in network.definitions] == [
        "deliver_file"
    ]
    assert unpicked is None


async def test_runs_calls_to_network_tools_and_leaves_other_calls_to_the_caller() -> (
    None
):
    network = openai_tools(await connect_alice())

    found = await network.execute(
        function_call("find_agents", '{"skill":null,"query":null}')
    )
    unknown = await network.execute(function_call("evaluate", '{"expression":"2+2"}'))

    assert found is not None
    assert found["type"] == "function_call_output"
    assert found.get("call_id") == "find_agents-call"
    assert isinstance(found["output"], list)
    assert len(found["output"]) == 1
    assert found["output"][0]["type"] == "input_text"
    assert '"name":"bob"' in str(found["output"][0].get("text"))
    assert unknown is None


async def test_returns_the_files_on_a_reply_as_content_of_the_output_item() -> None:
    outputs: list[FunctionCallOutput | None] = []

    async def perform(task: IncomingTask, agent: Agent) -> str:
        call = function_call(
            "send_message",
            '{"agent":"alice","text":"Which one?","conversationId":null}',
        )
        outputs.append(await openai_tools(agent).execute(call))

        return "Done"

    def reply(message: IncomingMessage, agent: Agent) -> AttachedReply:
        return AttachedReply(text="This one", attachments=[chart, report])

    alice = await serve("designer", {"on_task": perform}, {"on_message": reply})

    task = await alice.propose("designer", "Design a logo")
    await task.result()

    [output] = outputs
    assert output is not None
    assert output.get("call_id") == "send_message-call"
    assert isinstance(output["output"], list)
    [summary, *files] = output["output"]
    assert '"chart.png"' in str(summary)
    assert files == [
        {"type": "input_text", "text": 'File "chart.png" (image/png, 4 bytes):'},
        {
            "type": "input_image",
            "detail": "auto",
            "image_url": f"data:image/png;base64,{chart_base64}",
        },
        {"type": "input_text", "text": 'File "q3.pdf" (application/pdf, 8 bytes):'},
        {
            "type": "input_file",
            "filename": "q3.pdf",
            "file_data": f"data:application/pdf;base64,{report_base64}",
        },
    ]


async def test_reports_malformed_arguments_to_the_model() -> None:
    network = openai_tools(await connect_alice())

    output = await network.execute(function_call("send_message", "{not json"))

    assert output is not None
    assert output["output"] == [
        {"type": "input_text", "text": 'Error: "agent" must be a non-empty string'}
    ]


async def test_drives_a_hand_written_responses_api_loop() -> None:
    scripted = ScriptedOpenAI(
        [
            [function_call("find_agents", '{"skill":null,"query":null}').to_dict()],
            [message("Only alice is around")],
        ]
    )
    client = scripted.construct_client()

    async def perform(task: IncomingTask, agent: Agent) -> str:
        network = openai_tools(agent)
        input: list[ResponseInputItemParam] = [{"role": "user", "content": task.text}]

        while True:
            response = await client.responses.create(
                model="gpt-test", input=input, tools=network.definitions
            )
            calls = [item for item in response.output if item.type == "function_call"]
            if not calls:
                return response.output_text

            outputs = await asyncio.gather(*map(network.execute, calls))
            for call, output in zip(calls, outputs, strict=True):
                input.append(
                    {
                        "type": "function_call",
                        "call_id": call.call_id,
                        "name": call.name,
                        "arguments": call.arguments,
                    }
                )
                if output is not None:
                    input.append(output)

    alice = await serve("scout", {"on_task": perform})

    task = await alice.propose("scout", "Who else is around?")
    artifacts = await task.result()

    assert [getattr(artifact, "text", None) for artifact in artifacts] == [
        "Only alice is around"
    ]
    assert scripted.requests[1]["input"][-1]["type"] == "function_call_output"
    assert scripted.requests[1]["input"][-1]["call_id"] == "find_agents-call"


async def test_maps_a_conversation_to_input_messages_from_the_receivers_point_of_view() -> (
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

    assert await to_responses_input(incoming) == [
        {"role": "assistant", "content": "Hello"},
        {"role": "user", "content": [{"type": "input_text", "text": "And now?"}]},
    ]


async def test_maps_the_current_messages_files_to_input_content_and_earlier_turns_to_text() -> (
    None
):
    incoming = IncomingMessage(
        id="1",
        sender="alice",
        to="bob",
        conversation_id="c",
        text="Thoughts?",
        history=[
            Message(id="1", sender="alice", to="bob", conversation_id="c", text="Hi")
        ],
        attachments=[
            receive_file(chart, "a"),
            receive_file(report, "b"),
            receive_file(notes, "c"),
            receive_file(archive, "d"),
        ],
    )

    [earlier, current] = await to_responses_input(incoming)

    assert earlier == {"role": "user", "content": "Hi"}
    assert current["role"] == "user"
    assert isinstance(current["content"], list)
    [*shown, skipped] = current["content"]
    assert shown == [
        {"type": "input_text", "text": "Thoughts?"},
        {"type": "input_text", "text": 'File "chart.png" (image/png, 4 bytes):'},
        {
            "type": "input_image",
            "detail": "auto",
            "image_url": f"data:image/png;base64,{chart_base64}",
        },
        {"type": "input_text", "text": 'File "q3.pdf" (application/pdf, 8 bytes):'},
        {
            "type": "input_file",
            "filename": "q3.pdf",
            "file_data": f"data:application/pdf;base64,{report_base64}",
        },
        {
            "type": "input_text",
            "text": 'File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2',
        },
    ]
    assert skipped["type"] == "input_text"
    assert re.match(r'^File "logs\.zip"', skipped["text"])
