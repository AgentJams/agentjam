import { reviewSchema } from "@agentjam/lib-harness";
import type { ModelFactory } from "@agentjam/lib-models";
import { useMemoryMongo } from "@agentjam/lib-testing";
import { create, MemoryRelay, type Agent } from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AGENT_NAME,
  BLACK_BOX_SKILL_NAME,
  LOGIN_CHECK_MODEL,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import {
  loginRequirementSchema,
  type LoginRequirement,
} from "../src/blackbox/types.js";
import { database } from "../src/database/models.js";
import { fixAssessmentSchema } from "../src/fixes/types.js";
import { createMockModels, stubAssessment, type MockModels } from "./fakes.js";
import { readingWithFinding } from "./readings.js";

const SITE_URL = "https://shop.example.com";

const NO_LOGIN: LoginRequirement = {
  requiresLogin: false,
  reason: "The test only targets public pages.",
};

// INVARIANT: this lists every schema the agent has a model fill through Output.object, its own and
// the harness's review, which the finish gate asks for as a structured output.
const STRUCTURED_OUTPUTS = {
  loginRequirementSchema,
  fixAssessmentSchema,
  reviewSchema,
};

const MAX_OPTIONAL_FIELDS = 10;
const MAX_UNION_FIELDS = 16;

const nodesOf = (schema: unknown): Record<string, unknown>[] => {
  if (Array.isArray(schema)) {
    return schema.flatMap(nodesOf);
  }

  if (typeof schema !== "object" || schema === null) {
    return [];
  }

  const { properties = {}, ...keywords } = schema as Record<string, object>;

  return [
    schema as Record<string, unknown>,
    ...Object.values(properties).flatMap(nodesOf),
    ...Object.values(keywords).flatMap(nodesOf),
  ];
};

const shapeOf = (schema: z.ZodType) => {
  const nodes = nodesOf(z.toJSONSchema(schema));

  const optional = nodes.flatMap(({ properties, required }) =>
    Object.keys((properties as object | undefined) ?? {}).filter(
      (name) => !((required as string[] | undefined) ?? []).includes(name),
    ),
  );

  return {
    optional: optional.length,
    unions: nodes.filter(
      ({ anyOf, oneOf, type }) =>
        Array.isArray(anyOf) || Array.isArray(oneOf) || Array.isArray(type),
    ).length,
    records: nodes.filter(
      ({ additionalProperties }) => typeof additionalProperties === "object",
    ).length,
    references: nodes.filter((node) => "$ref" in node).length,
  };
};

describe("the structured outputs", () => {
  it.each(Object.entries(STRUCTURED_OUTPUTS))(
    "%s stays within what Claude compiles, and what the AI SDK sends without forcing a tool",
    (_name, schema) => {
      const { optional, unions, records, references } = shapeOf(schema);

      expect(optional).toBeLessThanOrEqual(MAX_OPTIONAL_FIELDS);
      expect(unions).toBeLessThanOrEqual(MAX_UNION_FIELDS);
      expect(records).toBe(0);
      expect(references).toBe(0);
    },
  );
});

describe("the model a task runs on", () => {
  let network: MemoryRelay;
  let requester: Agent;
  let security: Agent;
  let screening: MockModels;
  let testing: MockModels;

  useMemoryMongo(database);

  beforeEach(async () => {
    screening = createMockModels(() => NO_LOGIN);
    testing = createMockModels(() => NO_LOGIN);
    network = new MemoryRelay();
    stubAssessment({ readings: [readingWithFinding()] });
    vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");

    const modelFor: ModelFactory = (choice) =>
      (choice === LOGIN_CHECK_MODEL ? screening : testing).model;

    const handle = await create({
      name: AGENT_NAME,
      network,
      ...AgentServices.profile(),
    });

    security = await handle.connect(AgentServices.connection(modelFor));
    requester = await (await create({ name: "alice", network })).connect();

    const task = await requester.propose(AGENT_NAME, "Test my shop", {
      skill: BLACK_BOX_SKILL_NAME,
      input: {
        url: SITE_URL,
        instructions: "Check the response headers",
        model: "claude-opus-5-5",
      },
    });

    await task.result();
  });

  afterEach(async () => {
    await requester.close();
    await security.close();
  });

  it("asks the login check's model about the login alone", () => {
    expect(screening.screener.doGenerateCalls).toHaveLength(1);
    expect(screening.model.doGenerateCalls).toHaveLength(1);
  });

  it("directs the test and reviews its findings blind on the model the task chose", () => {
    expect(testing.director.doGenerateCalls.length).toBeGreaterThan(0);
    expect(testing.reviewer.doGenerateCalls).toHaveLength(1);
    expect(testing.screener.doGenerateCalls).toHaveLength(0);
  });

  it("sends Claude no strict tool, no forced tool call and no temperature", () => {
    const calls = [
      ...screening.model.doGenerateCalls,
      ...testing.model.doGenerateCalls,
    ];

    calls.forEach(({ tools, toolChoice, temperature }) => {
      expect(temperature).toBeUndefined();
      expect(toolChoice?.type ?? "auto").toBe("auto");

      expect(
        (tools ?? []).filter((tool) => "strict" in tool && tool.strict),
      ).toEqual([]);
    });
  });
});
