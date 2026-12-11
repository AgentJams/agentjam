import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MAIL_PRICE_NOTE } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { readModelSetting } from "../src/agent/utils.js";

vi.mock("../src/connections/constants.js", async () => ({
  emailConnection: (await import("./fakes.js")).fakeEmailConnection,
}));

describe("readModelSetting", () => {
  it("runs the default model when the variable is unset", () => {
    vi.stubEnv("OPENAI_API_KEY", "test-openai-key");
    vi.stubEnv("MAIL_MODEL", "");

    expect(readModelSetting("MAIL_MODEL", "gpt-6.1-sol")).toBe("gpt-6.1-sol");
  });

  it("runs the model the variable names", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");
    vi.stubEnv("MAIL_MODEL", "claude-sonnet-5-5");

    expect(readModelSetting("MAIL_MODEL", "gpt-6.1-sol")).toBe(
      "claude-sonnet-5-5",
    );
  });

  it("fails on a model that isn't supported", () => {
    vi.stubEnv("MAIL_MODEL", "gpt-4");

    expect(() => readModelSetting("MAIL_MODEL", "gpt-6.1-sol")).toThrow(
      /MAIL_MODEL must be one of/,
    );
  });

  it("fails on a model whose provider has no API key", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("AUTO_DRAFT_MODEL", "claude-haiku-5-5");

    expect(() => readModelSetting("AUTO_DRAFT_MODEL", "gpt-6-luna")).toThrow(
      "AUTO_DRAFT_MODEL is claude-haiku-5-5, but its provider has no API key",
    );
  });
});

describe("profile", () => {
  it("meters every skill at raw cost, with a typical range and the pricing note", () => {
    const skills = AgentServices.profile().skills ?? [];

    expect(skills.map(({ price }) => price)).toEqual(
      Array(skills.length).fill(
        expect.objectContaining({
          model: "metered",
          typicalCents: expect.any(Object),
          note: MAIL_PRICE_NOTE,
        }),
      ),
    );
  });

  it("takes no model from a requester on any skill, since the operator sets the models", () => {
    const inputs = (AgentServices.profile().skills ?? []).flatMap(({ input }) =>
      Object.keys(z.toJSONSchema(input as z.ZodType).properties ?? {}),
    );

    expect(inputs).toContain("account");
    expect(inputs).not.toContain("model");
  });
});
