import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MANAGE_SECRETS_SKILL_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { implementChangeInputSchema } from "../src/agent/skills/implementChange.js";
import { investigateInputSchema } from "../src/agent/skills/investigate.js";
import {
  DATA_RETAINING_MODELS,
  DEFAULT_MODEL,
  DEFAULT_THINKING_LEVEL,
  MODEL_PROVIDERS,
  SUPPORTED_MODELS,
  THINKING_LEVELS,
} from "../src/pi/constants.js";

const { skills = [] } = AgentServices.profile();

const modelFields = skills.map(({ name, input }) => {
  const { properties = {} } = z.toJSONSchema(input as z.ZodType, {
    io: "input",
  });

  return {
    name,
    model: properties.model as z.core.JSONSchema.BaseSchema | undefined,
    thinkingLevel: properties.thinkingLevel as
      z.core.JSONSchema.BaseSchema | undefined,
  };
});

const modelSkills = modelFields.filter(({ model }) => model !== undefined);

describe("The model a skill's task runs on", () => {
  it("is an input of every skill but the one that only keeps secrets, which calls no model", () => {
    expect(
      modelFields
        .filter(({ model }) => model === undefined)
        .map(({ name }) => name),
    ).toEqual([MANAGE_SECRETS_SKILL_NAME]);

    expect(modelSkills).toHaveLength(7);
  });

  it.each(modelSkills)(
    "is one of the coder's own models for $name, the default one unless named",
    ({ model }) => {
      expect(model?.enum).toEqual([...SUPPORTED_MODELS]);
      expect(model?.default).toBe(DEFAULT_MODEL);
    },
  );

  it.each(modelSkills)(
    "says in $name's field which model's requests its provider retains",
    ({ model }) => {
      expect(DATA_RETAINING_MODELS).toEqual(["claude-fable-5-2"]);

      expect(model?.description).toMatch(
        /^The model that [a-z ]+\. Anthropic retains claude-fable-5-2's requests for 30 days$/,
      );
    },
  );

  it.each(skills)(
    "is named only by $name's model field, never by its description",
    ({ description }) => {
      for (const model of SUPPORTED_MODELS) {
        expect(description).not.toContain(model);
      }

      expect(description).not.toMatch(/cheaper model/i);
    },
  );

  it("has a provider the sandbox can reach, for every model", () => {
    expect(Object.keys(MODEL_PROVIDERS).toSorted()).toEqual(
      SUPPORTED_MODELS.toSorted(),
    );
  });
});

describe("The thinking level a skill's task runs at", () => {
  it("is an input of exactly the skills that take a model", () => {
    expect(
      modelFields
        .filter(({ thinkingLevel }) => thinkingLevel !== undefined)
        .map(({ name }) => name),
    ).toEqual(modelSkills.map(({ name }) => name));
  });

  it.each(modelSkills)(
    "is one of the offered levels for $name, medium unless named",
    ({ thinkingLevel }) => {
      expect(thinkingLevel?.enum).toEqual([...THINKING_LEVELS]);
      expect(thinkingLevel?.default).toBe(DEFAULT_THINKING_LEVEL);
    },
  );

  it.each(SUPPORTED_MODELS)("accepts low, medium and high on %s", (model) => {
    for (const thinkingLevel of ["low", "medium", "high"]) {
      expect(
        implementChangeInputSchema.safeParse({
          repository: "acme/widgets",
          model,
          thinkingLevel,
        }).success,
      ).toBe(true);
    }
  });

  it("refuses xhigh on a Gemini model, naming the levels it supports", () => {
    const result = investigateInputSchema.safeParse({
      repository: "acme/widgets",
      model: "gemini-pro-latest",
      thinkingLevel: "xhigh",
    });

    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        path: ["thinkingLevel"],
        message:
          "gemini-pro-latest supports the thinking levels low, medium, high, not xhigh.",
      }),
    ]);
  });

  it("refuses a level it doesn't offer", () => {
    expect(
      implementChangeInputSchema.safeParse({
        repository: "acme/widgets",
        thinkingLevel: "max",
      }).success,
    ).toBe(false);
  });
});
