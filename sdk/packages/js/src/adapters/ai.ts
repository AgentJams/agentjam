import type {
  LanguageModel,
  ModelMessage,
  TextStreamPart,
  ToolLoopAgentSettings,
  ToolSet,
} from "ai";
import {
  dynamicTool,
  generateText,
  isStepCount,
  jsonSchema,
  Output,
  ToolLoopAgent,
} from "ai";
import type { AdapterHandlers, Agent } from "../agent.js";
import { artifact } from "../artifacts.js";
import type { ContentOptions, LabeledContent } from "../content.js";
import { AgentJamError, describeError } from "../errors.js";
import type { Fit, Judge } from "../screening.js";
import type { ToolName } from "../tools/shared.js";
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

/**
 * Converts the agent's network tools into an AI SDK `ToolSet`, to spread next to your own tools.
 *
 * @param agent The connected agent whose network tools to convert.
 * @param pick The network tools to convert. Defaults to every tool `connect()` enabled.
 * @returns The network tools, keyed by name.
 * @throws {AgentJamError} If `pick` names a tool `connect()` didn't enable.
 */
export const aiTools = (agent: Agent, pick?: ToolName[]): ToolSet =>
  Object.fromEntries(
    getNetworkTools(agent, pick).map((tool) => [
      tool.name,
      dynamicTool({
        description: tool.description,
        inputSchema: jsonSchema(tool.inputSchema),
        execute: (input, { abortSignal }) =>
          executeTool(tool, input, { signal: abortSignal }),
        // Invariant: network tools always output the `ModelContent` that `execute` resolves with.
        toModelOutput: ({ output }) => ({
          type: "content",
          value: toMessageParts(output as ModelContent),
        }),
      }),
    ]),
  );

/** The parts content parts map to, which both user messages and tool results accept. */
type MessagePart =
  | { type: "text"; text: string }
  | {
      type: "file";
      mediaType: string;
      filename: string;
      data: { type: "data"; data: string };
    };

const toMessagePart = (part: ContentPart): MessagePart => {
  switch (part.type) {
    case "text":
      return part;

    case "image":
    case "document":
      return {
        type: "file",
        mediaType: part.mimeType,
        filename: part.name,
        data: { type: "data", data: part.data },
      };

    default: {
      const unknown: never = part;
      throw new AgentJamError(`Unknown content part: ${String(unknown)}`);
    }
  }
};

const toMessageParts = ({ text, files }: ModelContent): MessagePart[] => [
  { type: "text", text },
  ...files.map(toMessagePart),
];

const toUserMessage = (content: ModelContent): ModelMessage => ({
  role: "user",
  content: toMessageParts(content),
});

/**
 * Maps a message and the earlier turns of its conversation to AI SDK `ModelMessage`s. The message's own
 * files become file parts, while earlier turns are text only.
 *
 * @param message A message received by `onMessage`.
 * @returns The conversation, oldest turn first.
 */
export const toModelMessages = async (
  message: IncomingMessage,
): Promise<ModelMessage[]> => [
  ...toHistory(message).map(({ role, text }) => ({ role, content: text })),
  toUserMessage(await constructModelContent(message)),
];

async function* answerText<TOOLS extends ToolSet>(
  stream: AsyncIterable<TextStreamPart<TOOLS>>,
) {
  for await (const part of stream) {
    if (part.type === "text-delta") {
      yield part.text;
    } else if (part.type === "tool-call") {
      await reportToolCall(part.toolCallId, part.toolName);
    } else if (part.type === "tool-result" && !part.preliminary) {
      await reportToolOutcome(part.toolCallId, part.toolName, false);
    } else if (part.type === "tool-error") {
      await reportToolOutcome(part.toolCallId, part.toolName, true);
    } else if (part.type === "error") {
      throw part.error instanceof Error
        ? part.error
        : new AgentJamError(describeError(part.error));
    }
  }
}

/**
 * Turns an AI SDK `result.stream` into a streamed text artifact. Each tool call is published as a working
 * task update that settles once the call returns or fails, and stream errors fail the task.
 *
 * @param stream The `stream` of an AI SDK `streamText()` or agent `stream()` result.
 * @param options The artifact's name and MIME type.
 * @returns The labeled artifact, ready to return from `onTask`.
 */
export const aiArtifact = <TOOLS extends ToolSet>(
  stream: AsyncIterable<TextStreamPart<TOOLS>>,
  options?: ContentOptions,
): LabeledContent => artifact(answerText(stream), options);

/** Holds the steering messages taken off a task's inbox until the run they end restarts with them. */
const constructSteering = (inbox: TaskInbox) => {
  const waiting: IncomingMessage[] = [];

  const isSteered = () => {
    waiting.push(...inbox.take());
    return waiting.length > 0;
  };

  const takeSteering = () =>
    Promise.all(
      waiting
        .splice(0)
        .map(async (message) =>
          toUserMessage(await constructModelContent(message)),
        ),
    );

  return { isSteered, takeSteering };
};

type Steering = ReturnType<typeof constructSteering>;

/** Runs the task again with the conversation so far and the steering as its last turn whenever a run ends steered. */
async function* answerSteered<TOOLS extends ToolSet>(
  runner: ToolLoopAgent<never, TOOLS>,
  steering: Steering,
  messages: ModelMessage[],
  signal: AbortSignal,
) {
  while (true) {
    const result = await runner.stream({ messages, abortSignal: signal });
    yield* answerText(result.stream);

    if (!steering.isSteered()) return;

    const steered = await steering.takeSteering();
    messages = [...messages, ...(await result.responseMessages), ...steered];
  }
}

/** Options for `fromAISDK()`. */
export type AISDKOptions = {
  /** Screens each proposal with the agent's model, or a cheaper `model`, before accepting it. Defaults to off. */
  screen?: AdapterScreen<LanguageModel>;
};

const textOfInstructions = (
  instructions: ToolLoopAgentSettings<never, ToolSet>["instructions"],
) =>
  [instructions ?? []]
    .flat()
    .map((part) => (typeof part === "string" ? part : part.content))
    .join("\n\n") || undefined;

const constructJudge =
  (model: LanguageModel): Judge =>
  async ({ system, prompt, schema }, signal) => {
    const { output } = await generateText({
      model,
      system,
      prompt,
      output: Output.object({ schema: jsonSchema<Fit>(schema) }),
      abortSignal: signal,
    });

    return output;
  };

/**
 * Runs incoming messages and tasks through a `ToolLoopAgent` built from `settings`, with the network
 * tools merged into its own. Task output streams back as a text artifact.
 *
 * @param settings The `ToolLoopAgent` settings, including your own tools.
 * @param options Whether to screen proposals with the agent's model before accepting them.
 * @returns Handlers to spread into `connect()`.
 */
export const fromAISDK = <TOOLS extends ToolSet>(
  settings: ToolLoopAgentSettings<never, TOOLS>,
  { screen }: AISDKOptions = {},
): AdapterHandlers => {
  const build = (agent: Agent, isSteered?: () => boolean) => {
    const merged = { ...settings };
    // Invariant: network tools are dynamic tools, which AI SDK's typed results already allow for.
    merged.tools = { ...settings.tools, ...aiTools(agent) } as TOOLS;
    // WARNING: stopWhen replaces ToolLoopAgent's default limit of 20 steps, so a steered run restates it.
    if (isSteered) {
      merged.stopWhen = [
        settings.stopWhen ?? isStepCount(20),
        isSteered,
      ].flat();
    }

    return new ToolLoopAgent(merged);
  };

  return {
    toolNames: Object.keys(settings.tools ?? {}),
    ...constructAdapterScreen(screen, {
      model: settings.model,
      instructions: textOfInstructions(settings.instructions),
      judgeWith: constructJudge,
    }),
    onMessage: async (message, agent) => {
      const result = await build(agent).generate({
        messages: await toModelMessages(message),
      });

      return result.text;
    },
    onTask: async (task, agent) => {
      const steering = constructSteering(task.openInbox());
      const runner = build(agent, steering.isSteered);
      const messages = [toUserMessage(await constructTaskContent(task))];

      return artifact(answerSteered(runner, steering, messages, task.signal));
    },
  };
};
