import { Database } from "@agentjam/lib-database";
import { MOCK_FINISH_REASON, MOCK_USAGE } from "@agentjam/lib-testing";
import {
  accept,
  create,
  MemoryRelay,
  type ProposeOptions,
} from "@agentjam/sdk";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { generateText, stepCountIs, tool, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { MongoTraceStore } from "../src/commands.js";
import { Trace, TraceConversation, TraceEvent } from "../src/models.js";
import { TraceServices } from "../src/services.js";
import type { RestoredConversation } from "../src/types.js";

export const AGENT = "tracer";

export const CHAT_SKILL = "Chat";

export const DIRECTOR = "director";

export const database = new Database();

export const store = new MongoTraceStore({
  traces: database.model(Trace),
  events: database.model(TraceEvent),
  conversations: database.model(TraceConversation),
});

export const toolCallStep = (
  toolName: string,
  input: object,
): LanguageModelV4GenerateResult => ({
  content: [
    {
      type: "tool-call",
      toolCallId: `${toolName}-call`,
      toolName,
      input: JSON.stringify(input),
    },
  ],
  finishReason: { unified: "tool-calls", raw: undefined },
  usage: MOCK_USAGE,
  warnings: [],
});

export const textStep = (text: string): LanguageModelV4GenerateResult => ({
  content: [{ type: "text", text }],
  finishReason: MOCK_FINISH_REASON,
  usage: MOCK_USAGE,
  warnings: [],
});

export const scriptedModel = (
  steps: LanguageModelV4GenerateResult[] | (() => never),
) =>
  new MockLanguageModelV4({
    modelId: "gpt-6-luna",
    doGenerate: Array.isArray(steps) ? steps : async () => steps(),
  });

const lookup = tool({
  description: "Looks a word up",
  inputSchema: z.object({ word: z.string() }),
  execute: async ({ word }) => `${word} means hello`,
});

/**
 * Starts an agent whose one skill restores its earlier conversation, records a note, and runs a model loop with a
 * lookup tool as the director, traced into `traceStore`, beside a requester that proposes its tasks.
 *
 * Postcondition: the caller must `close()` the network once the test is done.
 *
 * @param model The model every task runs on.
 *
 * @param traceStore Where the agent keeps its traces.
 *
 * @return The conversations each task restored, a way to run a task, and `close`.
 */
export const startAgent = async (
  model: LanguageModel,
  traceStore: MongoTraceStore = store,
) => {
  const relay = new MemoryRelay();
  const restored: (RestoredConversation | undefined)[] = [];

  const agentHandle = await create({
    name: AGENT,
    network: relay,
    description: "Answers with a lookup tool",
    skills: [
      {
        name: CHAT_SKILL,
        description: "Answers with a lookup tool",
        input: z.object({
          login: z
            .object({ username: z.string(), password: z.string() })
            .optional(),
        }),
      },
    ],
  });

  const agent = await agentHandle.connect({
    ...TraceServices.handlers(traceStore, AGENT, {
      privateInputKeys: ["password"],
    }),
    onProposal: () => accept(),
    onTask: async (task) => {
      restored.push(await TraceServices.restore(traceStore, task, DIRECTOR));
      TraceServices.record(task, { note: "starting" });

      const { text } = await generateText({
        model,
        prompt: task.text,
        tools: { lookup },
        stopWhen: stepCountIs(5),
        telemetry: { functionId: DIRECTOR },
      });

      return text;
    },
  });

  const requesterHandle = await create({
    name: "requester",
    network: relay,
    description: "Asks for answers",
  });

  const requester = await requesterHandle.connect({});

  return {
    restored,
    propose: (text: string, options: Partial<ProposeOptions> = {}) =>
      requester.propose(AGENT, text, {
        skill: CHAT_SKILL,
        input: {},
        ...options,
      }),
    close: async () => {
      await Promise.all([agent.close(), requester.close()]);
    },
  };
};
