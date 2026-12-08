import { MOCK_USAGE } from "@agentjam/lib-testing";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

const USAGE = {
  inputTokens: {
    total: 10_000,
    noCache: 10_000,
    cacheRead: 0,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1_000, text: 1_000, reasoning: undefined },
};

export const toolCallStep = (
  ...calls: { toolName: string; input: Record<string, unknown> }[]
) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      ...calls.map(({ toolName, input }, index) => ({
        type: "tool-call" as const,
        toolCallId: `call-${index}`,
        toolName,
        input: JSON.stringify(input),
      })),
      {
        type: "finish" as const,
        usage: USAGE,
        finishReason: { unified: "tool-calls" as const, raw: undefined },
      },
    ],
  }),
});

export const answerStep = (answer: string) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "answer" },
      { type: "text-delta" as const, id: "answer", delta: answer },
      { type: "text-end" as const, id: "answer" },
      {
        type: "finish" as const,
        usage: USAGE,
        finishReason: { unified: "stop" as const, raw: undefined },
      },
    ],
  }),
});

export const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: undefined },
  usage: USAGE,
  warnings: [],
});

export const pricedResult = (text: string) => ({
  ...textResult(text),
  usage: MOCK_USAGE,
});

type ScriptedStep = (
  prompt: string,
) => ReturnType<typeof toolCallStep> | ReturnType<typeof answerStep>;

export const conversationText = (prompt: unknown) =>
  JSON.stringify(prompt).replaceAll("\\", "");

export const scriptedModel = (...steps: ScriptedStep[]) => {
  let taken = 0;

  return new MockLanguageModelV4({
    modelId: "gpt-6-luna",
    doStream: async ({ prompt }) => steps[taken++]!(conversationText(prompt)),
  });
};

export const extractingModel = (
  read: (prompt: string) => unknown,
  ...steps: ScriptedStep[]
) => {
  let taken = 0;

  return new MockLanguageModelV4({
    modelId: "gpt-6-luna",
    doStream: async ({ prompt }) => steps[taken++]!(conversationText(prompt)),
    doGenerate: async ({ prompt }) =>
      pricedResult(JSON.stringify(read(conversationText(prompt)))),
  });
};

export const lastPlanId = (prompt: string) => {
  const planId = [...prompt.matchAll(/"planId":"([0-9a-f-]{36})"/g)].at(
    -1,
  )?.[1];

  if (planId === undefined) {
    throw new Error("The conversation mentions no plan id");
  }

  return planId;
};
