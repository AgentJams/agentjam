import { useMemoryMongo } from "@agentjam/lib-testing";
import { create, type Agent } from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { Secret } from "e2b";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME as RESEARCH_NAME } from "../../agents/research/src/agent/constants.js";
import { AgentServices as ResearchServices } from "../../agents/research/src/agent/services.js";
import { CraftServices } from "../../agents/research/src/craft/services.js";
import { database as ResearchDatabase } from "../../agents/research/src/database/models.js";
import { TraceCommands as ResearchTraces } from "../../agents/research/src/traces/commands.js";
import {
  classifierModel,
  crewModel,
  finishStep,
  planStep,
  researcherModel,
  researchSandbox,
  reviewerModel,
  scriptedModel,
  SKILLS,
  writeStep,
} from "../../agents/research/tests/researchFakes.js";
import type { ScriptedModel } from "../../agents/research/tests/types.js";
import {
  PROSPECT_SKILL,
  AGENT_NAME as SALES_NAME,
} from "../../agents/sales/src/agent/constants.js";
import { AgentServices as SalesServices } from "../../agents/sales/src/agent/services.js";
import { database as SalesDatabase } from "../../agents/sales/src/database/models.js";
import { TraceCommands as SalesTraces } from "../../agents/sales/src/traces/commands.js";
import { linkedinHit, stubSearch } from "../../agents/sales/tests/fakes.js";
import {
  promptText,
  stubApollo,
  toolCallStep,
} from "../../agents/sales/tests/network.js";
import { jsonl } from "../../agents/sales/tests/sandbox.js";
import { addressOf, RecordingRelay } from "./fakes.js";

const SALES = addressOf(SALES_NAME);

const RESEARCH = addressOf(RESEARCH_NAME);

const HUMAN = "carol";

const REQUEST = "Find buyers for our sales coaching product";

const FOLLOW_UP = "Add someone else from Acme";

const WEBSITE_REQUEST = "Read acme.example and say what Acme sells";

const PROSPECTS_FILE = "out/prospects.jsonl";

const JANE = linkedinHit("Jane Doe - VP Sales at Acme", "janedoe");

const JOHN = linkedinHit("John Smith - VP Sales at Acme", "johnsmith");

const row = (name: string, linkedinUrl: string) => ({
  name,
  linkedinUrl,
  rationale: "Owns the sales budget",
});

const searchPeople = () =>
  toolCallStep("searchPeople", { query: "VPs of Sales at fintech startups" });

const writeProspects = (rows: object[]) =>
  toolCallStep("write", { path: PROSPECTS_FILE, content: jsonl(rows) });

const submitProspects = () =>
  toolCallStep("submitProspects", {
    icp: "Sales leaders at fintech startups",
    file: PROSPECTS_FILE,
  });

let network: RecordingRelay;
let agents: Agent[] = [];
let human: Agent;
let director: ScriptedModel;
let salesModel: MockLanguageModelV4;

useMemoryMongo(SalesDatabase, { clearAfterEach: true });
useMemoryMongo(ResearchDatabase, { clearAfterEach: true });

const connectAgents = async () => {
  network = new RecordingRelay();
  salesModel = new MockLanguageModelV4({ modelId: "gpt-6.1-sol" });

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
    SalesServices.connection(() => salesModel),
  );

  const research = await researchHandle.connect(
    ResearchServices.connection((model) =>
      crewModel(
        {
          director: director.model,
          researcher: researcherModel({}),
          reviewer: reviewerModel([]),
          classifier: classifierModel([]),
        },
        model,
      ),
    ),
  );

  human = await (await create({ name: HUMAN, network })).connect({});
  agents = [human, sales, research];
};

const scriptSales = (...steps: ReturnType<typeof toolCallStep>[]) => {
  const doGenerate = vi.fn<MockLanguageModelV4["doGenerate"]>();

  steps.forEach((step) => doGenerate.mockResolvedValueOnce(step));
  salesModel.doGenerate = doGenerate;

  return doGenerate;
};

const endedTrace = (store: typeof SalesTraces, taskId: string) =>
  vi.waitFor(async () => {
    const trace = await store.trace(taskId);

    expect(trace?.endedAt).toBeDefined();

    return trace!;
  });

const prospect = (request: string, follows?: string) =>
  human.propose(SALES, request, {
    skill: PROSPECT_SKILL,
    input: { request, limit: 2 },
    follows,
  });

const researchedProspects = async () => {
  stubSearch(() => [JANE]);

  director.steps.push(
    planStep("What does Acme sell?"),
    writeStep(
      "report.md",
      "# Acme\n\nAcme sells payroll software to fintech startups.\n",
    ),
    finishStep(),
  );

  scriptSales(
    searchPeople(),
    toolCallStep("researchWithAgent", { request: WEBSITE_REQUEST }),
    writeProspects([row("Jane Doe", JANE.url)]),
    submitProspects(),
  );

  const task = await prospect(REQUEST);

  await task.result();
  await endedTrace(SalesTraces, task.id);

  return task;
};

beforeEach(async () => {
  vi.stubEnv("E2B_API_KEY", "test-e2b-key");
  vi.spyOn(Secret, "exists").mockResolvedValue(true);
  vi.spyOn(CraftServices, "skills").mockResolvedValue(SKILLS);

  researchSandbox();
  stubApollo();
  director = scriptedModel();

  await connectAgents();
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));

  agents = [];
});

describe("Traces of a task one agent delegates to another", () => {
  it("leaves each agent's part of the work in its own database", async () => {
    const task = await researchedProspects();
    const [delegated] = network.proposalsTo(RESEARCH);
    const researchTrace = await endedTrace(ResearchTraces, delegated!.id);
    const salesEvents = await SalesTraces.events(task.id);
    const researchEvents = await ResearchTraces.events(delegated!.id);

    expect(await SalesTraces.trace(task.id)).toMatchObject({
      agent: SALES_NAME,
      skill: PROSPECT_SKILL,
      requester: HUMAN,
      status: "completed",
    });

    expect(researchTrace).toMatchObject({
      agent: RESEARCH_NAME,
      requester: SALES,
      text: WEBSITE_REQUEST,
      status: "completed",
    });

    expect(salesEvents).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        functionId: "director",
        payload: expect.objectContaining({ toolName: "researchWithAgent" }),
      }),
    );

    expect(researchEvents).toContainEqual(
      expect.objectContaining({ kind: "step_start", functionId: "director" }),
    );

    expect(await SalesTraces.trace(delegated!.id)).toBeNull();
    expect(await ResearchTraces.trace(task.id)).toBeNull();
  });

  it("restores the earlier search's conversation in a follow-up of it", async () => {
    const first = await researchedProspects();

    stubSearch(() => [JOHN]);

    const doGenerate = scriptSales(
      searchPeople(),
      writeProspects([row("Jane Doe", JANE.url), row("John Smith", JOHN.url)]),
      submitProspects(),
    );

    await (await prospect(FOLLOW_UP, first.id)).result();

    const opening = promptText(doGenerate.mock.calls[0]![0]);

    expect(opening).toContain(REQUEST);
    expect(opening).toContain(WEBSITE_REQUEST);
    expect(opening).toContain(FOLLOW_UP);
    expect(network.proposalsTo(RESEARCH)).toHaveLength(1);
  });
});
