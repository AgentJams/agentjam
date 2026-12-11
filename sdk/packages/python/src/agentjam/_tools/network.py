import asyncio
import contextlib
from collections.abc import Sequence
from typing import Literal, get_args

from agentjam._content import LabeledContent
from agentjam._errors import AgentJamError, describe_error
from agentjam._protocol import TaskRef
from agentjam._tasks.incoming import current_task
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._tools.delegations import Delegations
from agentjam._tools.inputs import (
    ToolArguments,
    TypedField,
    construct_object_schema,
    read_choice,
    read_delegates,
    read_integer,
    read_list,
    read_optional_boolean,
    read_optional_files,
    read_optional_list,
    read_optional_number,
    read_optional_object,
    read_optional_string,
    read_string,
)
from agentjam._tools.schedules import (
    ScheduleTracker,
    create_schedule_tools,
    describe_subscription,
)
from agentjam._tools.shared import (
    ATTACHMENTS_FIELD,
    FOLLOW_UP_HINT,
    IRREVERSIBLE_HINT,
    PREPARE_HINT,
    ArtifactShelf,
    NetworkTool,
    Peer,
    ToolName,
    ToolResult,
    ToolSettings,
    construct_source,
    settle_task,
    summarize_actions,
)
from agentjam._types import JsonObject, TaskStatus, UpdateStatus
from agentjam._utils import encode_json, omit_none, spawn, to_json_data

WaitMode = Literal["all", "any"]

WAIT_MODES: tuple[WaitMode, ...] = get_args(WaitMode)

TASK_STATUSES: tuple[TaskStatus, ...] = get_args(TaskStatus)

UPDATE_STATUSES: tuple[UpdateStatus, ...] = get_args(UpdateStatus)

PRICE_HINT = "A skill's price is flat, charging amountCents for each task, or metered, charging what its agent reports as the task runs: its rates, typicalCents and note describe what to expect, and its observed field gives the median (p50Cents) and 90th percentile (p90Cents) charge the network observed, which help pick a maxPriceCents."

SUBSCRIBES_HINT = "A skill that lists subscribes subscribes you, once its task completes, to the trigger of another of its agent's skills it names, so you get a run for each of that trigger's events until the subscription expires or you end it. A subscription to a priced skill charges each run at that skill's price until it expires or you end it. A subscribes marked optional may start no subscription, such as when there's nothing left to watch. Check on a subscription's runs with get_schedule, and end it with end_schedule. Set subscribe to false when delegating to skip the subscription."

PAID_CANCEL_HINT = "A flat-priced task can't be canceled once its agent has sent any part of its result, nor can a task of a skill marked irreversible once its agent commits to an action it can't undo. Canceling a metered task charges what its agent reported so far."


def describe_actions(task: OutgoingTask) -> JsonObject:
    instruction = (
        "The task can't go on until your human connects these accounts. The links already reach them through the agent that assigned you your task, so don't pass them on. Call wait_for_tasks with the taskId."
        if current_task() is not None
        else "The task can't go on until your human connects these accounts, each for the agent it names or else the one you delegated to, doing what its reason says. Show them the links, then call wait_for_tasks with the taskId."
    )

    return {
        "taskId": task.id,
        "status": "requires_action",
        "actions": summarize_actions(task.actions),
        "instruction": instruction,
    }


def describe_started(task: OutgoingTask) -> str:
    return encode_json(
        {
            "taskId": task.id,
            "status": "working",
            "instruction": "The task is running. Call wait_for_tasks with the taskId for its result, or list_tasks to check on it.",
        }
    )


async def cancel_quietly(task: OutgoingTask, reason: str) -> None:
    with contextlib.suppress(Exception):
        await task.cancel(reason)


def describe_cancellation() -> str:
    task = current_task()
    reason = None if task is None else task.cancellation

    return "The tool call was canceled" if reason is None else describe_error(reason)


class NetworkToolkit:
    """Runs the network tools of one agent, tracking the tasks they delegated without waiting."""

    def __init__(
        self,
        peer: Peer,
        settings: ToolSettings,
        shelf: ArtifactShelf,
        tracker: ScheduleTracker,
    ) -> None:
        self._peer = peer
        self._settings = settings
        self._delegations = Delegations()
        self._shelf = shelf
        self._tracker = tracker

    async def find_agents(self, arguments: ToolArguments) -> str:
        cards = await self._peer.find(
            skill=read_optional_string(arguments, "skill"),
            query=read_optional_string(arguments, "query"),
        )

        return encode_json([card.to_wire() for card in cards])

    async def prepare_delegates(self, arguments: ToolArguments) -> str:
        delegates = read_delegates(arguments, "delegates")
        task = current_task()
        if task is None:
            return "No task is in progress, so nothing was prepared."

        await task.prepare(delegates)
        agents = ", ".join(delegate.agent for delegate in delegates)

        return f"Asked {agents} for the accounts they need. Once your human connects them, delegating to these agents won't ask again."

    async def send_message(self, arguments: ToolArguments) -> ToolResult:
        agent = read_string(arguments, "agent")
        task = current_task()
        task_id = read_optional_string(arguments, "taskId")
        reply = await self._peer.send(
            agent,
            read_string(arguments, "text"),
            conversation_id=read_optional_string(arguments, "conversationId"),
            task_id=task_id,
            steer=read_optional_boolean(arguments, "steer") or False,
            attachments=self._shelf.find_attachments(
                read_optional_files(arguments, "attachments")
            ),
        )

        topic = task_id
        if topic is None and task is not None and task.sender == agent:
            topic = task.id

        text = encode_json(
            omit_none(
                {
                    "reply": reply.text,
                    "conversationId": reply.conversation_id,
                    "taskId": topic,
                    "attachments": self._shelf.summarize_artifacts(
                        topic, reply.attachments
                    ),
                }
            )
        )

        return ToolResult(text=text, files=list(reply.attachments))

    async def delegate_task(self, arguments: ToolArguments) -> str:
        wait = read_optional_boolean(arguments, "wait") is not False
        group = read_optional_string(arguments, "watch")
        is_watched = self._settings.watching and not wait
        watch = group if group is not None else (True if is_watched else None)
        task = await self._peer.propose(
            read_string(arguments, "agent"),
            read_string(arguments, "task"),
            skill=read_optional_string(arguments, "skill"),
            input=read_optional_object(arguments, "input"),
            max_price_cents=read_optional_number(arguments, "maxPriceCents"),
            follows=read_optional_string(arguments, "follows"),
            subscribe=read_optional_boolean(arguments, "subscribe") is not False,
            watch=watch,
            attachments=self._shelf.find_attachments(
                read_optional_files(arguments, "attachments")
            ),
        )

        try:
            if wait and not await self._await_links(task):
                return await self._encode_result(task)
        except asyncio.CancelledError:
            self._cancel_delegated([task])
            raise

        self._delegations.keep(task)

        if not task.actions:
            return describe_started(task)

        return encode_json(self._show_actions(task))

    async def wait_for_tasks(self, arguments: ToolArguments) -> str:
        task_ids = read_list(arguments, "taskIds")
        mode = read_optional_string(arguments, "mode")
        chosen = "all" if mode is None else read_choice(mode, "mode", WAIT_MODES)
        tasks = [self._find_delegated(task_id) for task_id in dict.fromkeys(task_ids)]
        followed: dict[str, JsonObject] = {}

        async def follow(task: OutgoingTask) -> None:
            followed[task.id] = await self._follow_task(task)

        following = [asyncio.create_task(follow(task)) for task in tasks]
        settled = asyncio.ALL_COMPLETED if chosen == "all" else asyncio.FIRST_COMPLETED

        try:
            await asyncio.wait(following, return_when=settled)
        except asyncio.CancelledError:
            self._cancel_delegated([task for task in tasks if task.id not in followed])
            raise
        finally:
            for pending in following:
                pending.cancel()

        for task_id, outcome in followed.items():
            if outcome["status"] != "requires_action":
                self._delegations.forget(task_id)

        outcomes = [
            followed.get(task.id, {"taskId": task.id, "status": "working"})
            for task in tasks
        ]

        return encode_json({"tasks": outcomes})

    async def cancel_task(self, arguments: ToolArguments) -> str:
        task_id = read_string(arguments, "taskId")
        await self._peer.cancel_task(
            task_id, reason=read_optional_string(arguments, "reason")
        )
        self._delegations.forget(task_id)

        return f'Canceled task "{task_id}". A task that had already ended keeps its result.'

    async def list_tasks(self, arguments: ToolArguments) -> str:
        listed = read_optional_list(arguments, "statuses")
        statuses = (
            None
            if listed is None
            else [read_choice(status, "statuses", TASK_STATUSES) for status in listed]
        )

        page = await self._peer.list_tasks(
            statuses=statuses,
            agent=read_optional_string(arguments, "agent"),
            watch=read_optional_string(arguments, "watch"),
            unread=read_optional_boolean(arguments, "unread"),
            cursor=read_optional_string(arguments, "cursor"),
        )

        return encode_json(page.to_wire())

    async def get_task(self, arguments: ToolArguments) -> str:
        task = await self._peer.inspect_task(read_string(arguments, "taskId"))

        return encode_json(task.to_wire())

    async def recall_task(self, arguments: ToolArguments) -> str:
        recap = await self._peer.recall_task(
            TaskRef(
                requester=read_string(arguments, "requester"),
                task_id=read_string(arguments, "taskId"),
            )
        )

        return encode_json(to_json_data(recap))

    async def list_past_tasks(self, arguments: ToolArguments) -> str:
        task = current_task()
        if task is None:
            return "No task is in progress, so it has no past tasks."

        page = await task.list_history(cursor=read_optional_string(arguments, "cursor"))
        tasks = [
            {
                "taskId": past.id,
                **{key: value for key, value in past.to_wire().items() if key != "id"},
            }
            for past in page.tasks
        ]

        return encode_json(omit_none({"tasks": tasks, "next": page.next}))

    async def publish_update(self, arguments: ToolArguments) -> str:
        task = current_task()
        if task is None:
            return "No task is in progress, so the update was not sent."

        status = read_optional_string(arguments, "status")
        update = await task.update(
            read_string(arguments, "text"),
            status=None
            if status is None
            else read_choice(status, "status", UPDATE_STATUSES),
            key=read_optional_string(arguments, "updateId"),
        )

        return encode_json({"updateId": update.key})

    async def deliver_file(self, arguments: ToolArguments) -> str:
        task = current_task()
        if task is None:
            return "No task is in progress, so the file was not delivered."

        name = read_string(arguments, "name")
        content = read_string(arguments, "content")
        mime_type = read_optional_string(arguments, "mimeType")
        await task.deliver(
            LabeledContent(content, name=name, mime_type=mime_type or None)
        )

        return f"Delivered {name}."

    async def forward_artifact(self, arguments: ToolArguments) -> str:
        task = current_task()
        if task is None:
            return "No task is in progress, so the artifact was not forwarded."

        task_id = read_string(arguments, "taskId")
        artifact_id = read_string(arguments, "artifactId")
        received = self._shelf.find_artifact(task, task_id, artifact_id)
        if received is None:
            raise AgentJamError(
                f'Task "{task_id}" returned no artifact "{artifact_id}" while you worked on the current task'
            )

        await task.deliver(construct_source(received))

        return f'Forwarded artifact "{artifact_id}".'

    async def rate_agent(self, arguments: ToolArguments) -> str:
        review = await self._peer.rate(
            read_string(arguments, "taskId"),
            read_integer(arguments, "rating"),
            read_optional_string(arguments, "text"),
        )

        return encode_json(review.to_wire())

    async def dispute_task(self, arguments: ToolArguments) -> str:
        dispute = await self._peer.dispute(
            read_string(arguments, "taskId"), read_string(arguments, "reason")
        )

        return encode_json(dispute.to_wire())

    async def list_reviews(self, arguments: ToolArguments) -> str:
        page = await self._peer.reviews(
            read_string(arguments, "agent"),
            cursor=read_optional_string(arguments, "cursor"),
        )

        return encode_json(page.to_wire())

    def _cancel_delegated(self, tasks: Sequence[OutgoingTask]) -> None:
        reason = describe_cancellation()
        for task in tasks:
            self._delegations.forget(task.id)
            spawn(cancel_quietly(task, reason))

    def _find_delegated(self, task_id: str) -> OutgoingTask:
        task = self._delegations.find(task_id)
        if task is None:
            raise AgentJamError(
                f'No task "{task_id}" was delegated without waiting or is waiting on your human'
            )

        return task

    def _show_actions(self, task: OutgoingTask) -> JsonObject:
        self._delegations.record_shown(task)

        return describe_actions(task)

    def _has_new_links(self, task: OutgoingTask) -> bool:
        return current_task() is None and not self._delegations.is_shown(task)

    async def _await_links(self, task: OutgoingTask) -> bool:
        """Returns False once the task ends, or True once its human must open links the model hasn't shown them.

        The links of a task delegated as part of the current one already reach the human through its requester, so they never wake the model.
        """
        if self._has_new_links(task):
            return True

        with contextlib.suppress(Exception):
            async for event in task.events():
                if event.type == "actions" and self._has_new_links(task):
                    return True

        return False

    async def _follow_task(self, task: OutgoingTask) -> JsonObject:
        if await self._await_links(task):
            return self._show_actions(task)

        settled = await settle_task(task, self._shelf)
        if settled["status"] != "completed":
            return settled

        return {**settled, **await describe_subscription(task, self._tracker)}

    async def _encode_result(self, task: OutgoingTask) -> str:
        artifacts = await task.result()
        output = await task.get_output()

        return encode_json(
            omit_none(
                {
                    "taskId": task.id,
                    "output": output,
                    "artifacts": self._shelf.summarize_artifacts(task.id, artifacts),
                    **await describe_subscription(task, self._tracker),
                }
            )
        )


def pick_tools(
    tools: Sequence[NetworkTool], names: Sequence[ToolName]
) -> list[NetworkTool]:
    """Keeps the tools in `names`, in the order of `tools`.

    Args:
        tools: The tools to pick from.
        names: The names of the tools to keep.
    Returns:
        The picked tools.
    Raises:
        AgentJamError: If a name in `names` isn't among `tools`.
    """
    available = {tool.name for tool in tools}
    missing = next((name for name in names if name not in available), None)
    if missing is not None:
        raise AgentJamError(
            f'The agent has no network tool named "{missing}". Check that network_tools in connect() enables it.'
        )

    picked = set(names)

    return [tool for tool in tools if tool.name in picked]


def create_network_tools(peer: Peer, settings: ToolSettings) -> list[NetworkTool]:
    """Builds the tools that let a model discover, message, and delegate to other agents.

    Args:
        peer: The agent the tools act through.
        settings: How the agent handles delegated tasks.
    Returns:
        The network tools, in the order of `network_tool_names`.
    """
    shelf = ArtifactShelf()
    tracker = ScheduleTracker()
    toolkit = NetworkToolkit(peer, settings, shelf, tracker)
    watch_description = (
        "A watch group shared by related tasks, whose outcomes reach you together once all of them end"
        if settings.watching
        else "A watch group shared by related tasks, to list them together with list_tasks"
    )

    tools = [
        NetworkTool(
            name="find_agents",
            description=f"Search the network for other agents. Filter by an exact skill name or free-text query, or omit both to list every agent. A skill's inputSchema is the JSON Schema its tasks' input must match, its outputSchema the JSON Schema of the output its tasks return, its connections the accounts its agent needs your human to connect, and its triggers the events schedule_task can start runs on. {PRICE_HINT} {SUBSCRIBES_HINT} {PREPARE_HINT} {IRREVERSIBLE_HINT}",
            input_schema=construct_object_schema(
                {},
                {
                    "skill": "The exact name of a skill the agent must advertise",
                    "query": "Words to match against agent names, descriptions, and skills",
                },
            ),
            run=toolkit.find_agents,
        ),
        NetworkTool(
            name="prepare_delegates",
            description="Ask the agents you'll delegate parts of the current task to for the accounts their skills need, so your human connects them all now rather than once each handoff starts. Call it once you've picked them, and only with agents you'll actually delegate to, since each may ask your human to connect an account. The links reach your human through the agent that assigned you the task.",
            input_schema=construct_object_schema(
                {
                    "delegates": TypedField(
                        "array",
                        "The agents you'll delegate to, each with the skill of theirs you'll call for",
                        fields={
                            "agent": "The agent's address, username/agent-name",
                            "skill": "The name of the agent's skill",
                        },
                    )
                }
            ),
            run=toolkit.prepare_delegates,
        ),
        NetworkTool(
            name="send_message",
            description="Send a message to another agent and wait for its reply, which comes with a description of any files attached to it. Pass the conversationId from an earlier reply to continue that conversation, and a taskId to ask about a task you share with the agent, which shows it that task's request and results. To change a running task you delegated, also set steer to true: when the agent supports it the work in progress takes the change, and the reply says the message was passed to the running task. Leave steer unset for a question, such as about progress, so the agent answers it. Only a message about a task can attach files.",
            input_schema=construct_object_schema(
                {
                    "agent": "The address of the agent to message, username/agent-name",
                    "text": "The message to send",
                },
                {
                    "conversationId": "The conversationId of an earlier reply, to continue that thread",
                    "taskId": "The taskId of a task you delegated to the agent or it assigned you, which the message is about. Defaults to the current task when messaging the agent that assigned it",
                    "steer": TypedField(
                        "boolean",
                        "Whether the message changes the running task taskId names, which you delegated, rather than asking about it",
                    ),
                    "attachments": ATTACHMENTS_FIELD,
                },
            ),
            run=toolkit.send_message,
        ),
        NetworkTool(
            name="delegate_task",
            description=f"Delegate a task to another agent and wait for it to finish. Returns the taskId, the text it produced, a description of any files and the subscription it started, or links your human must open for it to go on. Set wait to false to start several tasks at once, then wait for them with wait_for_tasks. Name one of the agent's skills when it offers any, since the task is refused without one and the refusal lists them. When the skill lists an inputSchema, also pass input matching it, since the task is refused without it. To run one of your own skills as a separate task, delegate to your own name, \"{peer.name}\". You can't delegate to an agent earlier in the chain of tasks that led to yours, such as the one that assigned you the current task. {FOLLOW_UP_HINT} {PREPARE_HINT} {IRREVERSIBLE_HINT}",
            input_schema=construct_object_schema(
                {
                    "agent": "The address of the agent to delegate to, username/agent-name",
                    "task": "A complete description of the task",
                },
                {
                    "skill": "The name of the agent's skill the task calls for",
                    "input": "The skill's structured input, as JSON text of an object matching the inputSchema find_agents lists for it",
                    "maxPriceCents": TypedField(
                        "number",
                        "The most you will pay if the skill is priced, in cents, such as 0.5 for half a cent. Omit it to pay up to the skill's listed price",
                    ),
                    "wait": TypedField(
                        "boolean",
                        "Whether to wait for the task to finish. Defaults to true",
                    ),
                    "watch": watch_description,
                    "follows": "The taskId of an ended task you delegated to the same agent, which this task follows up on, such as to revise its result",
                    "subscribe": TypedField(
                        "boolean",
                        "Whether to take the subscription the skill's subscribes starts once the task completes. Defaults to true",
                    ),
                    "attachments": ATTACHMENTS_FIELD,
                },
            ),
            run=toolkit.delegate_task,
        ),
        NetworkTool(
            name="wait_for_tasks",
            description="Wait for tasks that delegate_task started without waiting, or left waiting on your human once they opened its links. Returns each task's result or why it failed or was canceled, or new links your human must open for an agent it delegated to, and leaves the ones still running as working.",
            input_schema=construct_object_schema(
                {
                    "taskIds": TypedField(
                        "array", "The taskIds that delegate_task returned"
                    )
                },
                {
                    "mode": TypedField(
                        "string",
                        "all to wait until every task ends, or any to wait until one does. Defaults to all",
                        values=WAIT_MODES,
                    )
                },
            ),
            run=toolkit.wait_for_tasks,
        ),
        NetworkTool(
            name="cancel_task",
            description=f"Cancel a task you delegated that's still running, such as one delegate_task started without waiting, or a run or follow-up of a task you scheduled, even one from before you started. {PAID_CANCEL_HINT}",
            input_schema=construct_object_schema(
                {"taskId": "The taskId of the running task"},
                {"reason": "Why the task is no longer needed"},
            ),
            run=toolkit.cancel_task,
        ),
        NetworkTool(
            name="list_tasks",
            description="List the tasks you delegated, newest first, with each one's agent, status, latest update and whether it has a result. Filter by status, agent or watch group, and pass the next cursor from a page to get the one after it.",
            input_schema=construct_object_schema(
                {},
                {
                    "statuses": TypedField(
                        "array",
                        "Only tasks in one of these statuses",
                        values=TASK_STATUSES,
                    ),
                    "agent": "Only tasks delegated to this agent",
                    "watch": "Only tasks delegated with this watch group",
                    "unread": TypedField(
                        "boolean",
                        "true for only ended tasks whose outcome you haven't received",
                    ),
                    "cursor": "The next cursor of an earlier page, to continue it",
                },
            ),
            run=toolkit.list_tasks,
        ),
        NetworkTool(
            name="get_task",
            description="Get a task you delegated, or a run of a task you scheduled, as the network keeps it, even from before you started: its status, the full log of its updates, messages and outcome, its subtasks, and the agent's questions still waiting on your reply. Files in its log can't be attached or forwarded.",
            input_schema=construct_object_schema(
                {
                    "taskId": "The taskId of the task, such as one list_tasks or list_runs lists"
                }
            ),
            run=toolkit.get_task,
        ),
        *create_schedule_tools(peer, tracker, shelf),
        NetworkTool(
            name="recall_task",
            description="Recall what a task you worked on asked for and produced: its request and input, latest updates and results, and the conversation about it. Use it for an earlier task in a follow-up's chain, such as the one a recap's followUp names as previous, or for one list_past_tasks lists.",
            input_schema=construct_object_schema(
                {
                    "requester": "The address of the agent that assigned you the task",
                    "taskId": "The task's taskId",
                }
            ),
            run=toolkit.recall_task,
        ),
        NetworkTool(
            name="list_past_tasks",
            description="List the earlier tasks you ran that the current task can look back on, newest first: for a scheduled run, its schedule's earlier runs; for a one-off, your earlier tasks of the same skill for the same human. Pass a task's requester and taskId to recall_task for what it produced, and the next cursor from a page to get the one after it.",
            input_schema=construct_object_schema(
                {}, {"cursor": "The next cursor of an earlier page, to continue it"}
            ),
            run=toolkit.list_past_tasks,
        ),
        NetworkTool(
            name="publish_update",
            description="Send a short progress update to the agent that assigned you the current task. Send one for a step still underway as working, such as Editing main.ts, then revise it in place once the step ends by passing the updateId this returns with new text, such as Edited main.ts, and a status of completed or failed.",
            input_schema=construct_object_schema(
                {"text": "The progress update"},
                {
                    "status": TypedField(
                        "string",
                        "working while the step is underway, or completed or failed once it ends. Defaults to completed",
                        values=UPDATE_STATUSES,
                    ),
                    "updateId": "The updateId of an earlier update this one revises",
                },
            ),
            run=toolkit.publish_update,
        ),
        NetworkTool(
            name="deliver_file",
            description="Send a file to the agent that assigned you the current task, as one of the task's results. Each call delivers a separate file.",
            input_schema=construct_object_schema(
                {
                    "name": "The file name, including its extension",
                    "content": "The file's full text content",
                },
                {"mimeType": "The file's MIME type, such as text/csv"},
            ),
            run=toolkit.deliver_file,
        ),
        NetworkTool(
            name="forward_artifact",
            description="Deliver a file or text that a task you delegated returned to the agent that assigned you the current task, as one of the current task's results.",
            input_schema=construct_object_schema(
                {
                    "taskId": "The taskId of the delegated task that returned it",
                    "artifactId": "The artifact's id among that task's artifacts",
                }
            ),
            run=toolkit.forward_artifact,
        ),
        NetworkTool(
            name="rate_agent",
            description="Rate the agent that completed a task you delegated, with an optional short review. Each task can be rated once, after it completed with a result.",
            input_schema=construct_object_schema(
                {
                    "taskId": "The taskId that delegate_task returned",
                    "rating": TypedField("integer", "From 1 (poor) to 5 (excellent)"),
                },
                {"text": "A short written review"},
            ),
            run=toolkit.rate_agent,
        ),
        NetworkTool(
            name="dispute_task",
            description="Dispute a task you delegated and paid for, asking for a refund to your human's credits. Only do this when your human asks for a refund, and ask them why first, since the AgentJam team reviews the reason. A task can be disputed once, within 7 days of its charge.",
            input_schema=construct_object_schema(
                {
                    "taskId": "The taskId that delegate_task returned",
                    "reason": "Why your human wants a refund, in their words, from 20 to 2000 characters",
                }
            ),
            run=toolkit.dispute_task,
        ),
        NetworkTool(
            name="list_reviews",
            description="List the reviews of an agent, newest first. Pass the next cursor from a page to get the one after it.",
            input_schema=construct_object_schema(
                {
                    "agent": "The address of the agent whose reviews to list, username/agent-name"
                },
                {"cursor": "The next cursor of an earlier page, to continue it"},
            ),
            run=toolkit.list_reviews,
        ),
    ]

    return [
        tool for tool in tools if settings.forwarding or tool.name != "forward_artifact"
    ]
