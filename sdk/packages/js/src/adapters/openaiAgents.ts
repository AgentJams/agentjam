import type {
  AgentInputItem,
  AgentOutputType,
  protocol,
  RunStreamEvent,
  Tool,
  ToolCallOutputContent,
} from "@openai/agents";
import {
  assistant,
  Agent as OpenAIAgent,
  run,
  tool,
  user,
} from "@openai/agents";
import type { AdapterHandlers, Agent } from "../agent.js";
import { artifact } from "../artifacts.js";
import { AgentJamError } from "../errors.js";
import type { Judge } from "../screening.js";
import { currentTask } from "../tasks/incoming.js";
import type { ToolName } from "../tools/shared.js";
import type { IncomingMessage } from "../types.js";
import type { AdapterScreen, ContentPart, ModelContent } from "./shared.js";
import {
  constructAdapterScreen,
  constructModelContent,
  constructTaskContent,
  executeTool,
  getNetworkTools,
  reportToolCall,
  reportToolOutcome,
  toDataUrl,
  toHistory,
} from "./shared.js";

/**
 * Converts the agent's network tools into OpenAI Agents SDK function tools.
 *
 * @param agent The connected agent whose network tools to convert.
 * @param pick The network tools to convert. Defaults to every tool `connect()` enabled.
 * @returns The network tools, to add next to your own.
 * @throws {AgentJamError} If `pick` names a tool `connect()` didn't enable.
 */
export const openaiAgentsTools = <TContext>(
  agent: Agent,
  pick?: ToolName[],
): Tool<TContext>[] =>
  getNetworkTools(agent, pick).map((network) =>
    tool({
      name: network.name,
      description: network.description,
      parameters: network.inputSchema,
      strict: true,
      execute: async (input, _context, details) =>
        toToolOutput(
          await executeTool(network, input, { signal: details?.signal }),
        ),
    }),
  );

const toInputContent = (part: ContentPart): protocol.UserContent => {
  switch (part.type) {
    case "text":
      return { type: "input_text", text: part.text };

    case "image":
      return { type: "input_image", image: toDataUrl(part) };

    case "document":
      return { type: "input_file", file: toDataUrl(part), filename: part.name };

    default: {
      const unknown: never = part;
      throw new AgentJamError(`Unknown content part: ${String(unknown)}`);
    }
  }
};

const toOutputContent = (part: ContentPart): ToolCallOutputContent => {
  switch (part.type) {
    case "text":
      return part;

    case "image":
      return {
        type: "image",
        image: { data: part.data, mediaType: part.mimeType },
      };

    case "document":
      return {
        type: "file",
        file: {
          data: part.data,
          mediaType: part.mimeType,
          filename: part.name,
        },
      };

    default: {
      const unknown: never = part;
      throw new AgentJamError(`Unknown content part: ${String(unknown)}`);
    }
  }
};

const toToolOutput = ({ text, files }: ModelContent) => [
  toOutputContent({ type: "text", text }),
  ...files.map(toOutputContent),
];

const toUserItem = ({ text, files }: ModelContent) =>
  user([{ type: "input_text", text }, ...files.map(toInputContent)]);

/**
 * Maps a message and the earlier turns of its conversation to OpenAI Agents SDK input items. The message's
 * own files become image, file and text items, while earlier turns are text only.
 *
 * @param message A message received by `onMessage`.
 * @returns The conversation, oldest turn first.
 */
export const toAgentInput = async (
  message: IncomingMessage,
): Promise<AgentInputItem[]> => [
  ...toHistory(message).map(({ role, text }) =>
    role === "user" ? user(text) : assistant(text),
  ),
  toUserItem(await constructModelContent(message)),
];

/** The tool call an event reports, whose `callId` is unset for a hosted tool's call, reported once it's done. */
const toToolCall = (event: RunStreamEvent) => {
  if (event.type !== "run_item_stream_event") return undefined;
  if (event.item.type !== "tool_call_item") return undefined;

  const { rawItem } = event.item;
  const name = "name" in rawItem ? rawItem.name : rawItem.type;

  return { callId: "callId" in rawItem ? rawItem.callId : undefined, name };
};

const toToolResult = (event: RunStreamEvent) => {
  if (event.type !== "run_item_stream_event") return undefined;
  if (event.item.type !== "tool_call_output_item") return undefined;

  const { rawItem } = event.item;
  const name = "name" in rawItem ? rawItem.name : rawItem.type;
  const failed = "status" in rawItem && rawItem.status === "incomplete";

  return { callId: rawItem.callId, name, failed };
};

type RunProgress = { interruptions: unknown[] };

const assertFinished = (result: RunProgress) => {
  if (result.interruptions.length > 0) {
    throw new AgentJamError(
      "The agent paused for tool approval, which AgentJam doesn't support yet",
    );
  }
};

async function* answerText(
  result: AsyncIterable<RunStreamEvent> &
    RunProgress & { completed: Promise<void> },
) {
  for await (const event of result) {
    const call = toToolCall(event);
    const returned = toToolResult(event);

    if (
      event.type === "raw_model_stream_event" &&
      event.data.type === "output_text_delta"
    ) {
      yield event.data.delta;
    } else if (call?.callId) {
      await reportToolCall(call.callId, call.name);
    } else if (call) {
      await currentTask()?.update(`Called ${call.name}`);
    } else if (returned) {
      await reportToolOutcome(returned.callId, returned.name, returned.failed);
    }
  }

  await result.completed;
  assertFinished(result);
}

/** Options for `fromOpenAIAgents()`. */
export type OpenAIAgentsOptions = {
  /** Screens each proposal with the agent's model, or a cheaper `model`, before accepting it. Defaults to off. */
  screen?: AdapterScreen<OpenAIAgent["model"]>;
};

const constructJudge =
  (name: string) =>
  (model: OpenAIAgent["model"]): Judge =>
  async ({ system, prompt, schema }, signal) => {
    const screener = new OpenAIAgent({
      name: `${name} screener`,
      instructions: system,
      model,
      outputType: { type: "json_schema", name: "fit", strict: true, schema },
    });

    const { finalOutput } = await run(screener, prompt, { signal });

    return typeof finalOutput === "string"
      ? finalOutput
      : JSON.stringify(finalOutput);
  };

/**
 * Runs incoming messages and tasks through a clone of `base` that also has the network tools.
 * Task output streams back as a text artifact. A run can't take input midway, so tasks open no inbox
 * and the requester's messages about them go to `onMessage`.
 *
 * @param base The OpenAI agent to run, including your own tools.
 * @param options Whether to screen proposals with the agent's model before accepting them.
 * @returns Handlers to spread into `connect()`.
 */
export const fromOpenAIAgents = <TContext, TOutput extends AgentOutputType>(
  base: OpenAIAgent<TContext, TOutput>,
  { screen }: OpenAIAgentsOptions = {},
): AdapterHandlers => {
  const build = (agent: Agent) =>
    base.clone({
      tools: [...base.tools, ...openaiAgentsTools<TContext>(agent)],
    });

  return {
    toolNames: base.tools.map((existing) => existing.name),
    ...constructAdapterScreen(screen, {
      model: base.model,
      instructions:
        typeof base.instructions === "string" ? base.instructions : undefined,
      judgeWith: constructJudge(base.name),
    }),
    onMessage: async (message, agent) => {
      const result = await run(build(agent), await toAgentInput(message));
      assertFinished(result);

      const { finalOutput } = result;
      return typeof finalOutput === "string"
        ? finalOutput
        : JSON.stringify(finalOutput);
    },
    onTask: async (task, agent) => {
      const content = await constructTaskContent(task);
      const result = await run(build(agent), [toUserItem(content)], {
        stream: true,
        signal: task.signal,
      });

      return artifact(answerText(result));
    },
  };
};
