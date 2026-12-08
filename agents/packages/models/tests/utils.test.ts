import type { Proposal } from "@agentjam/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { modelGate } from "../src/index.js";

const proposalOf = (input: unknown) =>
  ({ from: "requester", text: "Research", input }) as Proposal;

describe("modelGate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a model whose provider has no API key", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");

    expect(modelGate(proposalOf({ model: "claude-opus-5-5" }))).toEqual({
      accepted: false,
      reason: "claude-opus-5-5 isn't available right now. Choose another model",
    });
  });

  it("passes a proposal whose model's provider has a key on to the skill", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");

    expect(modelGate(proposalOf({ model: "gpt-6.1-sol" }))).toBeUndefined();
  });

  it("passes a proposal of a skill that takes no model, whatever keys are missing", () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");

    expect(modelGate(proposalOf(undefined))).toBeUndefined();
    expect(modelGate(proposalOf({ name: "Ada" }))).toBeUndefined();
  });
});
