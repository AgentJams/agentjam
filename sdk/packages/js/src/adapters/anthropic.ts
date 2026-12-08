import type Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import type { BetaMessageStream } from "@anthropic-ai/sdk/lib/BetaMessageStream";
import type { BetaRunnableTool } from "@anthropic-ai/sdk/lib/tools/BetaRunnableTool";
import type {
  BetaToolRunner,
  BetaToolRunnerParams,
} from "@anthropic-ai/sdk/lib/tools/BetaToolRunner";
import type {
  BetaMessage,
  BetaMessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type {
  Base64ImageSource,
  Base64PDFSource,
  Tool,
  ToolResultBlockParam,
  ToolUseBlock,
} from "@anthropic-ai/sdk/resources/messages/messages";
import type { AdapterHandlers, Agent } from "../agent.js";
import { artifact } from "../artifacts.js";
import { AgentJamError } from "../errors.js";
import type { Judge } from "../screening.js";
import type { ToolCallOptions, ToolName } from "../tools/shared.js";
import type { IncomingMessage, TaskInbox } from "../types.js";
import type { AdapterScreen, ContentPart, ModelContent } from "./shared.js";
import {
  constructAdapterScreen,
  constructModelContent,
  constructTaskContent,
  executeTool,
  getNetworkTools,
  reportToolCall,
  reportToolOutcome,
  toHistory,
} from "./shared.js";

/** Everything `client.beta.messages.toolRunner()` accepts except the messages, which come from the network. */
export type AnthropicParams = Omit<
  BetaToolRunnerParams,
  "messages" | "tools"
> & {
  tools?: BetaToolRunnerParams["tools"];
};

/** The network tools as Messages API tool definitions, plus a dispatcher for the model's calls to them. */
export type AnthropicTools = {
  /** The tool definitions to send alongside your own. */
  definitions: Tool[];
  /**
   * Runs a call to a network tool.
   *
   * @param toolUse The model's `tool_use` block.
   * @param options Forwarded to the tool, e.g. an abort signal.
   * @returns The tool's result block, or `undefined` if the call is for one of your tools.
   */
  execute: (
    toolUse: Pick<ToolUseBlock, "id" | "name" | "input">,
    options?: ToolCallOptions,
  ) => Promise<ToolResultBlockParam | undefined>;
};

/** The blocks content parts map to, which both the Messages API and its beta accept. */
type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: Base64ImageSource }
  | { type: "document"; title: string; source: Base64PDFSource };

const toContentBlock = (part: ContentPart): ContentBlock => {
  switch (part.type) {
    case "text":
      return part;

    case "image":
      return {
        type: "image",
        source: { type: "base64", media_type: part.mimeType, data: part.data },
      };

    case "document":
      return {
        type: "document",
        title: part.name,
        source: { type: "base64", media_type: part.mimeType, data: part.data },
      };

    default: {
      const unknown: never = part;
      throw new AgentJamError(`Unknown content part: ${String(unknown)}`);
    }
  }
};

const toContent = ({ text, files }: ModelContent): ContentBlock[] => [
  { type: "text", text },
  ...files.map(toContentBlock),
];

/**
 * Exposes the agent's network tools to a hand-written `messages.create()` loop.
 *
 * @param agent The connected agent whose network tools to expose.
 * @param pick The network tools to expose. Defaults to every tool `connect()` enabled.
 * @returns The tool definitions to send, and a dispatcher for the model's calls.
 * @throws {AgentJamError} If `pick` names a tool `connect()` didn't enable.
 */
export const anthropicTools = (
  agent: Agent,
  pick?: ToolName[],
): AnthropicTools => {
  const picked = getNetworkTools(agent, pick);
  const tools = new Map(picked.map((tool) => [tool.name, tool]));

  return {
    definitions: picked.map(({ name, description, inputSchema }) => ({
      name,
      description,
      input_schema: inputSchema,
    })),
    execute: async (toolUse, options) => {
      const tool = tools.get(toolUse.name);
      if (!tool) return undefined;

      const output = await executeTool(tool, toolUse.input, options);

      return {
        type: "tool_result",
        tool_use_id: toolUse.id,
        content: toContent(output),
      };
    },
  };
};

/**
 * Converts the agent's network tools into runnable tools for Anthropic's beta tool runner.
 *
 * @param agent The connected agent whose network tools to convert.
 * @param pick The network tools to convert. Defaults to every tool `connect()` enabled.
 * @returns The network tools, to add next to your own.
 * @throws {AgentJamError} If `pick` names a tool `connect()` didn't enable.
 */
export const anthropicRunnableTools = (
  agent: Agent,
  pick?: ToolName[],
): BetaRunnableTool[] =>
  getNetworkTools(agent, pick).map((tool) =>
    betaTool({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      run: async (input, context) => {
        const output = await executeTool(tool, input, {
          signal: context?.signal ?? undefined,
        });

        return toContent(output);
      },
    }),
  );

const toUserMessage = (content: ModelContent): BetaMessageParam => ({
  role: "user",
  content: toContent(content),
});

/**
 * Maps a message and the earlier turns of its conversation to Anthropic message params. The message's own
 * files become image, document and text blocks, while earlier turns are text only.
 *
 * @param message A message received by `onMessage`.
 * @returns The conversation, oldest turn first.
 */
export const toAnthropicMessages = async (
  message: IncomingMessage,
): Promise<BetaMessageParam[]> => [
  ...toHistory(message).map(({ role, text }) => ({ role, content: text })),
  toUserMessage(await constructModelContent(message)),
];

const textOf = (message: BetaMessage) =>
  message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");

const toBlocks = (message: BetaMessageParam | null) => {
  const content = message?.content ?? [];

  return typeof content === "string"
    ? [{ type: "text" as const, text: content }]
    : content;
};

/** Adds the messages queued in a task's inbox once a turn ends, after the results of the turn's tool calls. */
const steerRunner = async (
  runner: BetaToolRunner<true>,
  turn: BetaMessageStream,
  inbox: TaskInbox,
) => {
  const messages = inbox.take();
  if (messages.length === 0) return;

  const reply = await turn.finalMessage();
  const results = await runner.generateToolResponse();
  const steering = await Promise.all(
    messages.map(async (message) =>
      toContent(await constructModelContent(message)),
    ),
  );

  // WARNING: messages pushed between turns replace the turn's reply, so the reply and its tool results go first.
  runner.pushMessages(
    { role: "assistant", content: reply.content },
    { role: "user", content: [...toBlocks(results), ...steering.flat()] },
  );
};

/** Settles the updates of the turn's tool calls, named by their ids, with the results the runner gave the model. */
const reportToolResults = async (
  runner: BetaToolRunner<true>,
  calls: Map<string, string>,
) => {
  if (calls.size === 0) return;

  const results = toBlocks(await runner.generateToolResponse()).filter(
    (block) => block.type === "tool_result",
  );

  for (const { tool_use_id: id, is_error: failed } of results) {
    const name = calls.get(id);
    if (name) await reportToolOutcome(id, name, failed === true);
  }
};

async function* answerText(runner: BetaToolRunner<true>, inbox: TaskInbox) {
  for await (const turn of runner) {
    const calls = new Map<string, string>();

    for await (const event of turn) {
      if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
      ) {
        yield event.delta.text;
      } else if (
        event.type === "content_block_start" &&
        event.content_block.type === "tool_use"
      ) {
        const { id, name } = event.content_block;
        calls.set(id, name);
        await reportToolCall(id, name);
      }
    }

    await reportToolResults(runner, calls);
    await steerRunner(runner, turn, inbox);
  }
}

/** Options for `fromAnthropic()`. */
export type AnthropicOptions = {
  /** Screens each proposal with the agent's model, or a cheaper `model`, before accepting it. Defaults to off. */
  screen?: AdapterScreen<AnthropicParams["model"]>;
};

const fitTool = "record_fit";

const screenTokens = 1024;

const textOfSystem = (system: AnthropicParams["system"]) =>
  typeof system === "string"
    ? system
    : system?.map(({ text }) => text).join("\n\n");

const constructJudge =
  (client: Anthropic) =>
  (model: AnthropicParams["model"]): Judge =>
  async ({ system, prompt, schema }, signal) => {
    const reply = await client.messages.create(
      {
        model,
        max_tokens: screenTokens,
        system,
        messages: [{ role: "user", content: prompt }],
        tools: [
          {
            name: fitTool,
            description: "Records how fully the agent can do the proposal",
            input_schema: schema,
          },
        ],
        tool_choice: { type: "tool", name: fitTool },
      },
      { signal },
    );

    const recorded = reply.content.find((block) => block.type === "tool_use");
    if (!recorded) throw new AgentJamError("The model recorded no fit");

    return JSON.stringify(recorded.input);
  };

/**
 * Runs incoming messages and tasks through Anthropic's tool runner with `params`, adding the
 * network tools to its own. Task output streams back as a text artifact.
 *
 * @param client The Anthropic client to run the model with.
 * @param params The tool runner params, including your own tools.
 * @param options Whether to screen proposals with the agent's model before accepting them.
 * @returns Handlers to spread into `connect()`.
 */
export const fromAnthropic = (
  client: Anthropic,
  params: AnthropicParams,
  { screen }: AnthropicOptions = {},
): AdapterHandlers => {
  const tools = params.tools ?? [];
  const settings = (agent: Agent, messages: BetaMessageParam[]) => ({
    ...params,
    messages,
    tools: [...tools, ...anthropicRunnableTools(agent)],
  });

  return {
    toolNames: tools.flatMap((tool) => ("name" in tool ? [tool.name] : [])),
    ...constructAdapterScreen(screen, {
      model: params.model,
      instructions: textOfSystem(params.system),
      judgeWith: constructJudge(client),
    }),
    onMessage: async (message, agent) => {
      const runner = client.beta.messages.toolRunner(
        settings(agent, await toAnthropicMessages(message)),
      );

      return textOf(await runner);
    },
    onTask: async (task, agent) => {
      const inbox = task.openInbox();
      const content = await constructTaskContent(task);
      const runner = client.beta.messages.toolRunner(
        {
          ...settings(agent, [toUserMessage(content)]),
          stream: true,
        },
        { signal: task.signal },
      );

      return artifact(answerText(runner, inbox));
    },
  };
};
