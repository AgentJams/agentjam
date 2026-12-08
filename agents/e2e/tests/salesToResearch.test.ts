import { budgetFor } from "@agentjam/lib-harness";
import { SUPPORTED_MODELS, type SupportedModel } from "@agentjam/lib-models";
import { artifactText } from "@agentjam/lib-testing";
import { create, type Agent, type AgentHandlers } from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { Secret } from "e2b";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME as RESEARCH_NAME } from "../../agents/research/src/agent/constants.js";
import { AgentServices as ResearchServices } from "../../agents/research/src/agent/services.js";
import { NO_ANSWER } from "../../agents/research/src/clarify/constants.js";
import { CraftServices } from "../../agents/research/src/craft/services.js";
import {
  PROJECT_PACK_NAME,
  RESEARCH_BUDGET,
} from "../../agents/research/src/research/constants.js";
import {
  classifierModel,
  crewModel,
  finishStep,
  jsonStep,
  planStep,
  promptOf,
  researcherModel,
  researchSandbox,
  reviewerModel,
  scriptedModel,
  SKILLS,
  toolStep,
  writeStep,
} from "../../agents/research/tests/researchFakes.js";
import type { ScriptedModel } from "../../agents/research/tests/types.js";
import {
  ACCOUNT_BRIEF_SKILL,
  AGENT_NAME as SALES_NAME,
} from "../../agents/sales/src/agent/constants.js";
import { AgentServices as SalesServices } from "../../agents/sales/src/agent/services.js";
import type { AccountBrief } from "../../agents/sales/src/briefs/types.js";
import { RESEARCH_SKILL } from "../../agents/sales/src/research/constants.js";
import { ResearchServices as SalesResearchServices } from "../../agents/sales/src/research/services.js";
import { expectFits, heldCents, publishedSkill } from "./contracts.js";
import { addressOf, RecordingRelay } from "./fakes.js";

const SALES = addressOf(SALES_NAME);

const RESEARCH = addressOf(RESEARCH_NAME);

const HUMAN = "carol";

const QUESTION =
  "Which Acme do you mean: Acme Corp of Ohio, or Acme Ltd of Leeds?";

const REVENUE = "How did Acme's revenue change in 2025?";

const REPORT = "# Acme\n\nAcme sells payroll software to fintech startups.\n";

// INVARIANT: neither DEFAULT_MODEL nor on its provider, so research can only run on it if the sales
// agent passed its task's model on.
const BRIEF_MODEL: SupportedModel = "claude-haiku-5-5";

let network: RecordingRelay;
let agents: Agent[] = [];
let human: Agent;
let director: ScriptedModel;
let researchModels: SupportedModel[];

/**
 * Connects the sales agent and the research agent's real skills and a human on one relay, the
 * research agent's director following the script it is given.
 *
 * @param humanHandlers How the human answers, which is not at all unless given.
 */
const connectAgents = async (humanHandlers: AgentHandlers = {}) => {
  network = new RecordingRelay();

  const salesHandle = await create({
    name: SALES,
    network,
    ...SalesServices.profile(),
  });

  const researchHandle = await create({
    name: RESEARCH,
    network,
    ...ResearchServices.profile(),
  });

  const sales = await salesHandle.connect(
    SalesServices.connection(() => new MockLanguageModelV4()),
  );

  const research = await researchHandle.connect(
    ResearchServices.connection((model) => {
      researchModels.push(model);

      return crewModel(
        {
          director: director.model,
          researcher: researcherModel({}),
          reviewer: reviewerModel([]),
          classifier: classifierModel([]),
        },
        model,
      );
    }),
  );

  human = await (await create({ name: HUMAN, network })).connect(humanHandlers);
  agents = [human, sales, research];
};

const researchCapCents = async (model: SupportedModel) => {
  const propose = vi.fn(async (..._request: Parameters<Agent["propose"]>) => ({
    result: async () => [],
  }));

  await SalesResearchServices.research(
    { propose } as unknown as Agent,
    "Brief me on Acme",
    { model, signal: new AbortController().signal },
  );

  return propose.mock.calls[0]?.[2]?.maxPriceCents;
};

/**
 * Has the sales agent brief the human on Acme through the research agent's Deep Research, whose
 * director asks the requester one question first.
 *
 * @return The brief, and the research agent's question as the sales agent received it.
 */
const briefOnAcme = async () => {
  const task = await human.propose(SALES, "Brief me on Acme", {
    skill: ACCOUNT_BRIEF_SKILL,
    input: {
      company: "Acme",
      companyUrl: "https://acme.example",
      model: BRIEF_MODEL,
    },
  });

  const { brief } = JSON.parse(
    artifactText(await task.result(), "account-brief.json"),
  ) as AccountBrief;

  const [research, ...others] = network.proposalsTo(RESEARCH);

  expect(others).toEqual([]);

  expect(research).toMatchObject({
    from: SALES,
    skill: RESEARCH_SKILL,
    maxPriceCents: await researchCapCents(BRIEF_MODEL),
  });

  await expectFits(research!, ResearchServices.profile(), BRIEF_MODEL);

  expect(new Set(researchModels)).toEqual(new Set([BRIEF_MODEL]));

  const [question, ...more] = network
    .deliveriesTo(SALES)
    .filter(({ type }) => type === "message");

  expect(more).toEqual([]);
  expect(question).toMatchObject({ from: RESEARCH, text: QUESTION });

  return { brief, question: question! };
};

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");
  vi.spyOn(Secret, "exists").mockResolvedValue(true);
  vi.spyOn(CraftServices, "skills").mockResolvedValue(SKILLS);

  researchSandbox();
  director = scriptedModel();
  researchModels = [];
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));

  agents = [];
});

describe("The sales agent's account briefs, researched by the research agent", () => {
  it("passes the research agent's question up to the sales agent's requester, and briefs with the report and the packed project", async () => {
    const asked: string[] = [];

    director.steps.push(
      planStep(REVENUE),
      toolStep("ask", { question: QUESTION }),
      jsonStep({ added: [], retired: [] }),
      writeStep("report.md", REPORT),
      finishStep(),
    );

    await connectAgents({
      onMessage: ({ text }) => {
        asked.push(text);

        return "Acme Corp of Ohio.";
      },
    });

    const { brief } = await briefOnAcme();

    expect(asked).toEqual([`${RESEARCH}: ${QUESTION}`]);

    expect(promptOf(director.model, 2)).toContain(
      "The requester answered: Acme Corp of Ohio.",
    );

    expect(brief).toContain("Acme sells payroll software to fintech startups.");
    expect(brief).toContain(`[file ${PROJECT_PACK_NAME}]`);
  });

  it("answers the research agent's question with an error at once when the sales agent's requester takes no messages, and the research goes on", async () => {
    director.steps.push(
      planStep(REVENUE),
      toolStep("ask", { question: QUESTION }),
      writeStep("report.md", REPORT),
      finishStep(),
    );

    await connectAgents();

    const { brief, question } = await briefOnAcme();

    expect(network.deliveriesTo(RESEARCH)).toContainEqual(
      expect.objectContaining({
        type: "error",
        replyTo: question.id,
        failure: { code: "messages_not_accepted", agent: HUMAN },
      }),
    );

    expect(promptOf(director.model, 2)).toContain(NO_ANSWER);
    expect(brief).toContain("Acme sells payroll software to fintech startups.");
  });
});

describe("The sales agent's price cap on Deep Research", () => {
  it.each(SUPPORTED_MODELS)(
    "covers what research holds up front and its model budget, on %s",
    async (model) => {
      const capCents = await researchCapCents(model);

      const { price } = publishedSkill(
        ResearchServices.profile(),
        RESEARCH_SKILL,
      );

      expect(capCents).toBeGreaterThanOrEqual(heldCents(price));

      expect(capCents).toBeGreaterThanOrEqual(
        budgetFor(RESEARCH_BUDGET, model).maxCents,
      );
    },
  );
});
