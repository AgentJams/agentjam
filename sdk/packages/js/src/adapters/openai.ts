import type {
  EasyInputMessage,
  FunctionTool,
  ResponseFunctionToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import type { Agent } from "../agent.js";
import { AgentJamError } from "../errors.js";
import type { ToolCallOptions, ToolName } from "../tools/shared.js";
import type { IncomingMessage } from "../types.js";
import type { ContentPart, ModelContent } from "./shared.js";
import {
  constructModelContent,
  executeTool,
  getNetworkTools,
  toDataUrl,
  toHistory,
} from "./shared.js";

/** The network tools as Responses API function definitions, plus a dispatcher for the model's calls to them. */
export type OpenAITools = {
  /** The function definitions to send alongside your own. */
  definitions: FunctionTool[];
  /**
   * Runs a call to a network tool.
   *
   * @param call The model's function call output item.
   * @param options Forwarded to the tool, e.g. an abort signal.
   * @returns The tool's output item, or `undefined` if the call is for one of your tools.
   */
  execute: (
    call: ResponseFunctionToolCall,
    options?: ToolCallOptions,
  ) => Promise<ResponseInputItem.FunctionCallOutput | undefined>;
};

/** The content items content parts map to, which both input messages and function call outputs accept. */
type InputContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; detail: "auto"; image_url: string }
  | { type: "input_file"; filename: string; file_data: string };

const toInputContent = (part: ContentPart): InputContent => {
  switch (part.type) {
    case "text":
      return { type: "input_text", text: part.text };

    case "image":
      return {
        type: "input_image",
        detail: "auto",
        image_url: toDataUrl(part),
      };

    case "document":
      return {
        type: "input_file",
        filename: part.name,
        file_data: toDataUrl(part),
      };

    default: {
      const unknown: never = part;
      throw new AgentJamError(`Unknown content part: ${String(unknown)}`);
    }
  }
};

const toContent = ({ text, files }: ModelContent): InputContent[] => [
  { type: "input_text", text },
  ...files.map(toInputContent),
];

const parseArguments = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Exposes the agent's network tools to a hand-written Responses API loop.
 *
 * @param agent The connected agent whose network tools to expose.
 * @param pick The network tools to expose. Defaults to every tool `connect()` enabled.
 * @returns The function definitions to send, and a dispatcher for the model's calls.
 * @throws {AgentJamError} If `pick` names a tool `connect()` didn't enable.
 */
export const openaiTools = (agent: Agent, pick?: ToolName[]): OpenAITools => {
  const picked = getNetworkTools(agent, pick);
  const tools = new Map(picked.map((tool) => [tool.name, tool]));

  return {
    definitions: picked.map(({ name, description, inputSchema }) => ({
      type: "function",
      name,
      description,
      parameters: inputSchema,
      strict: true,
    })),
    execute: async (call, options) => {
      const tool = tools.get(call.name);
      if (!tool) return undefined;

      const output = await executeTool(
        tool,
        parseArguments(call.arguments),
        options,
      );

      return {
        type: "function_call_output",
        call_id: call.call_id,
        output: toContent(output),
      };
    },
  };
};

/**
 * Maps a message and the earlier turns of its conversation to Responses API input messages. The message's
 * own files become image, file and text content, while earlier turns are text only.
 *
 * @param message A message received by `onMessage`.
 * @returns The conversation, oldest turn first.
 */
export const toResponsesInput = async (
  message: IncomingMessage,
): Promise<EasyInputMessage[]> => [
  ...toHistory(message).map(({ role, text }) => ({ role, content: text })),
  { role: "user", content: toContent(await constructModelContent(message)) },
];
