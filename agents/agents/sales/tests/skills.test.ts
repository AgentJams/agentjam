import { stubSandbox, testSkillFiles } from "@agentjam/lib-testing";
import {
  accept,
  artifact,
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type JsonObject,
} from "@agentjam/sdk";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AGENT_NAME,
  ENRICH_PERSON_SKILL,
  PROSPECT_SKILL,
  REFRESH_LIST_SKILL,
  VERIFY_EMAIL_SKILL,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { CRAFT_SKILLS_DIR } from "../src/craft/constants.js";
import {
  RESEARCH_AGENT_NAME,
  RESEARCH_SKILL,
} from "../src/research/constants.js";
import {
  APOLLO_HOST,
  linkedinHit,
  stubApis,
  stubSearch,
  zeroBounce,
  ZEROBOUNCE_HOST,
} from "./fakes.js";
import { jsonl, projectPath } from "./sandbox.js";

const REQUESTER_NAME = "carol-the-requester";
const RESEARCH_FINDINGS = "Acme sells payroll software to fintech startups.";

const JANE_PROFILE = linkedinHit("Jane Doe - VP Sales at Acme", "janedoe");

let network: MemoryRelay;
let model: MockLanguageModelV4;
let sales: Agent;
let requester: Agent;
let researcher: Agent;
let chargedCents: number;
let researchRequests: string[];
let researchInputs: unknown[];
let chosenModels: string[];

const stubApollo = () => {
  vi.stubEnv("APOLLO_API_KEY", "test-key");

  stubApis({
    [APOLLO_HOST]: (_, body) => {
      const { first_name } = body as { first_name: string };

      return {
        person: {
          email: `${first_name.toLowerCase()}@acme.com`,
          email_status: "verified",
        },
      };
    },
  });
};

const runSkill = async (skill: string, input: JsonObject) => {
  const task = await requester.propose(AGENT_NAME, "Run this skill", {
    skill,
    input,
  });

  const [result] = await task.result();

  if (result?.type !== "text") throw new Error("Expected a JSON artifact");

  return JSON.parse(result.text);
};

const toolCallStep = (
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
  usage: {
    inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 100, text: 100, reasoning: 0 },
  },
  warnings: [],
});

beforeEach(async () => {
  network = new MemoryRelay();
  model = new MockLanguageModelV4({ modelId: "gpt-6-luna" });
  chargedCents = 0;
  researchRequests = [];
  researchInputs = [];
  chosenModels = [];

  const salesHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  sales = await salesHandle.connect({
    ...AgentServices.connection((choice) => {
      chosenModels.push(choice);

      return model;
    }),
    onTaskStarted: (task) => {
      const incrementCost = task.incrementCost.bind(task);

      vi.spyOn(task, "incrementCost").mockImplementation((costCents) => {
        chargedCents += costCents;
        incrementCost(costCents);
      });
    },
  });

  const researchHandle = await create({
    name: RESEARCH_AGENT_NAME,
    network,
    description: "Researches anything on the web",
    skills: [
      {
        name: RESEARCH_SKILL,
        description: "Researches a request in depth",
        input: z.object({ model: z.string().optional() }),
        price: { model: "flat", amountCents: 100, currency: "usd" },
      },
    ],
  });

  researcher = await researchHandle.connect({
    onProposal: () => accept(),
    onTask: (task) => {
      researchRequests.push(task.text);
      researchInputs.push(task.input);

      return artifact(RESEARCH_FINDINGS, {
        name: "report.md",
        mimeType: "text/markdown",
      });
    },
  });

  const requesterHandle = await create({
    name: REQUESTER_NAME,
    network,
    description: "Requests sales tasks",
  });

  requester = await requesterHandle.connect({});
});

afterEach(async () => {
  await Promise.all(
    [sales, researcher, requester].map((agent) => agent.close()),
  );
});

testSkillFiles(CRAFT_SKILLS_DIR);

describe("proposals", () => {
  it("refuses a task without input", async () => {
    const proposal = requester.propose(AGENT_NAME, "Find Jane Doe's email", {
      skill: ENRICH_PERSON_SKILL,
    });

    await expect(proposal).rejects.toThrow(
      /"enrich-person" skill has an input schema, so the proposal must include input/,
    );
  });

  it("refuses input that doesn't match the skill's schema", async () => {
    const proposal = requester.propose(AGENT_NAME, "Enrich these people", {
      skill: ENRICH_PERSON_SKILL,
      input: { people: [] },
    });

    await expect(proposal).rejects.toThrow(/doesn't match its schema/);
  });

  it("rejects a blank name, which only the full schema catches", async () => {
    const proposal = requester.propose(AGENT_NAME, "Find this person's email", {
      skill: ENRICH_PERSON_SKILL,
      input: { people: [{ name: "   " }] },
    });

    await expect(proposal).rejects.toBeInstanceOf(TaskRejectedError);
  });

  it("rejects a prospecting model whose provider has no API key", async () => {
    const proposal = requester.propose(AGENT_NAME, "Find buyers", {
      skill: PROSPECT_SKILL,
      input: {
        request: "Find buyers for our product",
        model: "claude-opus-5-5",
      },
    });

    await expect(proposal).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );
  });

  it("rejects email verification when no verifier is configured", async () => {
    const proposal = requester.propose(AGENT_NAME, "Verify this address", {
      skill: VERIFY_EMAIL_SKILL,
      input: { emails: ["jane@acme.com"] },
    });

    await expect(proposal).rejects.toBeInstanceOf(TaskRejectedError);
  });

  it("rejects prospecting when no sandbox is configured", async () => {
    vi.stubEnv("E2B_API_KEY", "");

    const proposal = requester.propose(AGENT_NAME, "Find our buyers", {
      skill: PROSPECT_SKILL,
      input: { request: "Find buyers for our sales coaching product" },
    });

    await expect(proposal).rejects.toThrow(
      /"prospect" isn't available right now/,
    );
  });
});

describe("skills", () => {
  it("enriches one person and charges the provider's cost", async () => {
    stubApollo();

    const {
      people: [person],
    } = await runSkill(ENRICH_PERSON_SKILL, {
      people: [{ name: "Jane Doe", linkedinUrl: JANE_PROFILE.url }],
    });

    expect(person.email).toEqual({
      address: "jane@acme.com",
      status: "valid",
      source: "apollo",
    });

    expect(chargedCents).toBe(3);
  });

  it("finds LinkedIn profiles without enriching them, as a one-off refresh-list", async () => {
    stubSearch(() => [
      JANE_PROFILE,
      { title: "Acme blog", url: "https://acme.com/blog", text: "" },
    ]);

    const { people, changed } = await runSkill(REFRESH_LIST_SKILL, {
      query: "VPs of Sales at payroll companies",
    });

    expect(people).toEqual([
      {
        name: "Jane Doe",
        linkedinUrl: JANE_PROFILE.url,
        title: "VP Sales",
        company: "Acme",
        headline: "VP Sales at Acme",
      },
    ]);

    expect(changed).toBe(false);
    expect(chargedCents).toBe(0);
  });

  it("enriches a batch of people", async () => {
    stubApollo();

    const { people } = await runSkill(ENRICH_PERSON_SKILL, {
      people: [
        { name: "Jane Doe", company: "Acme" },
        { name: "John Smith", company: "Acme" },
      ],
    });

    expect(
      people.map(({ email }: { email: { address: string } }) => email.address),
    ).toEqual(["jane@acme.com", "john@acme.com"]);
  });

  it("verifies email addresses", async () => {
    vi.stubEnv("ZEROBOUNCE_API_KEY", "test-key");

    stubApis({
      [ZEROBOUNCE_HOST]: zeroBounce({
        "jane@acme.com": "valid",
        "info@acme.com": "catch-all",
      }),
    });

    const { results } = await runSkill(VERIFY_EMAIL_SKILL, {
      emails: ["jane@acme.com", "info@acme.com", "nobody@acme.com"],
    });

    expect(results).toEqual([
      { email: "jane@acme.com", status: "valid" },
      { email: "info@acme.com", status: "catch_all" },
      { email: "nobody@acme.com", status: "invalid" },
    ]);

    expect(chargedCents).toBeCloseTo(2.4);
  });

  it("prospects with the research agent's help and enriches each prospect", async () => {
    const sandbox = stubSandbox();

    stubApollo();
    stubSearch(() => [JANE_PROFILE]);

    sandbox.on(/leads select/, () => {
      sandbox.files.set(
        projectPath("out/prospects.jsonl"),
        jsonl([
          {
            name: "Jane Doe",
            linkedinUrl: JANE_PROFILE.url,
            title: "VP Sales",
            company: "Acme",
            companyDomain: "acme.com",
            score: 90,
            rationale: "Owns the sales budget",
          },
        ]),
      );
    });

    model.doGenerate = vi
      .fn()
      .mockResolvedValueOnce(
        toolCallStep("researchWithAgent", {
          request: "Who does Acme sell to?",
        }),
      )
      .mockResolvedValueOnce(
        toolCallStep("searchPeople", {
          query: "VPs of Sales at fintech startups",
        }),
      )
      .mockResolvedValueOnce(
        toolCallStep("bash", {
          command: "leads dedupe && leads score && leads select --limit 10",
          timeoutSeconds: null,
        }),
      )
      .mockResolvedValueOnce(
        toolCallStep("submitProspects", {
          icp: "Sales leaders at fintech startups",
          file: "out/prospects.jsonl",
        }),
      );

    const report = await runSkill(PROSPECT_SKILL, {
      request: "Find buyers for our sales coaching product",
      companyUrl: "https://acme.com",
      model: "gpt-6.2-astra",
    });

    expect(chosenModels).toEqual(["gpt-6.2-astra"]);
    expect(researchRequests).toEqual(["Who does Acme sell to?"]);
    expect(researchInputs).toEqual([{ model: "gpt-6.2-astra" }]);

    expect(report).toMatchObject({
      icp: "Sales leaders at fintech startups",
      prospects: [
        {
          name: "Jane Doe",
          rationale: "Owns the sales budget",
          score: 90,
          email: { address: "jane@acme.com", source: "apollo" },
        },
      ],
    });

    expect(chargedCents).toBeCloseTo(3.06);
  });
});
