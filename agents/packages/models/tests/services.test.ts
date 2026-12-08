import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MODEL_PROVIDERS,
  ModelServices,
  SUPPORTED_MODELS,
} from "../src/index.js";

describe("ModelServices.objectOutput", () => {
  it("has every Claude model write objects as JSON text, and every GPT model through structured outputs", () => {
    const outputs = SUPPORTED_MODELS.map((model) => [
      MODEL_PROVIDERS[model],
      ModelServices.objectOutput(model),
    ]);

    expect(new Set(outputs.map((pair) => pair.join(" ")))).toEqual(
      new Set(["openai structured", "anthropic json"]),
    );
  });

  it("reads the model a built language model names", () => {
    expect(
      ModelServices.objectOutput(
        ModelServices.languageModel("claude-sonnet-5-5"),
      ),
    ).toBe("json");

    expect(
      ModelServices.objectOutput(ModelServices.languageModel("gpt-6.1-sol")),
    ).toBe("structured");

    expect(
      ModelServices.objectOutput(
        new MockLanguageModelV4({ modelId: "gpt-6.1-sol" }),
      ),
    ).toBe("structured");
  });

  it("refuses a model it doesn't support", () => {
    expect(() => ModelServices.objectOutput(new MockLanguageModelV4())).toThrow(
      "Model mock-model-id is not currently supported",
    );
  });
});

const sentBodies = () => {
  const bodies: Record<string, unknown>[] = [];

  vi.stubEnv("OPENAI_API_KEY", "test-key");

  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));

    return Response.json({
      id: "resp_1",
      created_at: 0,
      model: "gpt-6.1-sol",
      output: [
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Hi", annotations: [] }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });

  return bodies;
};

describe("ModelServices.languageModel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends store: false on every GPT model's requests", async () => {
    const bodies = sentBodies();

    const gptModels = SUPPORTED_MODELS.filter(
      (model) => MODEL_PROVIDERS[model] === "openai",
    );

    for (const model of gptModels) {
      await generateText({
        model: ModelServices.languageModel(model),
        prompt: "Hello",
      });
    }

    expect(bodies.map((body) => [body.model, body.store])).toEqual(
      gptModels.map((model) => [model, false]),
    );
  });

  it("keeps a call's other provider options but overrides its store", async () => {
    const bodies = sentBodies();

    await generateText({
      model: ModelServices.languageModel("gpt-6.1-sol"),
      prompt: "Hello",
      providerOptions: { openai: { store: true, user: "someone" } },
    });

    expect(bodies[0]).toMatchObject({ store: false, user: "someone" });
  });
});
