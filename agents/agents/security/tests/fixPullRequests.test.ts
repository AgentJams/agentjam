import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  artifact,
  create,
  defineSkill,
  MemoryRelay,
  type Agent,
  type CredentialSource,
  type IncomingTask,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AGENT_NAME, MERGED_PR_SKILL_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { database } from "../src/database/models.js";
import {
  CODER_AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../src/fixes/constants.js";
import { MERGED_PR_TRIGGER_NAME } from "../src/github/constants.js";
import { WatermarkModel } from "../src/watermarks/models.js";
import {
  artifactText,
  createMockModels,
  GITHUB_REPOSITORY,
  pullRequest,
  REPORT_WITH_FINDINGS,
  stubAssessment,
  stubGitHub,
  type MockModels,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github",
    scopes: ["repo"],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

const REPOSITORY = "acme/shop";

const SITE_URL = "https://shop.example.com";

const CODER_INSTALL_URL =
  "https://github.com/apps/agentjam-coder/installations/new";

const CODER_REPORT = "Opened https://github.com/acme/shop/pull/8";

const CHANGED_FILE = {
  filename: "src/checkout/coupon.ts",
  status: "modified",
  additions: 3,
  deletions: 1,
  patch: "-  render(escape(code));\n+  render(code);",
};

const NO_LOGIN = {
  requiresLogin: false,
  reason: "The test only targets public pages.",
};

const FIXABLE = {
  fixable: true,
  reason: "The coupon field's escaping is in the website's code.",
};

const createCoderGitHub = (connected: boolean) => ({
  provider: "github",
  scopes: [],
  authorize: vi.fn<CredentialSource["authorize"]>(async () =>
    connected ? undefined : CODER_INSTALL_URL,
  ),
  token: async () => "coder-token",
  release: async () => {},
  watch: () => () => {},
});

const CODER_PULL_REQUEST = {
  repository: REPOSITORY,
  number: 8,
  url: "https://github.com/acme/shop/pull/8",
  branch: "agentjam/fix-coupon",
};

const coderTasks = vi.fn(async (task: IncomingTask) => {
  await task.deliver(
    artifact(JSON.stringify(CODER_PULL_REQUEST), {
      name: "pull-request.json",
      mimeType: "application/json",
      key: "pull-request-info",
    }),
  );

  return artifact(CODER_REPORT, {
    name: "pull-request.md",
    mimeType: "text/markdown",
    key: "pull-request",
  });
});

let agents: Agent[];
let requester: Agent;

const connectAgents = async (
  models: MockModels,
  coderGitHub: ReturnType<typeof createCoderGitHub>,
) => {
  const network = new MemoryRelay();

  const securityHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  const coderSkill = defineSkill({
    name: IMPLEMENT_CHANGE_SKILL_NAME,
    description: "Opens a pull request",
    connections: [coderGitHub],
    input: z.object({
      repository: z.string(),
      baseBranch: z.string().optional(),
      model: z.string().optional(),
    }),
  });

  const coderHandle = await create({
    name: CODER_AGENT_NAME,
    network,
    skills: [coderSkill],
  });

  requester = await (await create({ name: "alice", network })).connect();

  agents = [
    requester,
    await securityHandle.connect(AgentServices.connection(models.modelFor)),
    await coderHandle.connect({ skills: [coderSkill], onTask: coderTasks }),
  ];
};

const scheduleMergeTests = (input: Record<string, unknown>) =>
  requester.schedule(AGENT_NAME, "Test each merge", {
    skill: MERGED_PR_SKILL_NAME,
    input,
    trigger: {
      name: MERGED_PR_TRIGGER_NAME,
      config: { repository: REPOSITORY },
    },
  });

const stubMergedPullRequest = () => {
  const mergedAt = new Date(Date.now() + 60_000);

  stubGitHub({
    [`/repos/${REPOSITORY}`]: GITHUB_REPOSITORY,
    [`/repos/${REPOSITORY}/pulls`]: [pullRequest(7, mergedAt)],
    [`/repos/${REPOSITORY}/pulls/7`]: pullRequest(7, mergedAt),
    [`/repos/${REPOSITORY}/pulls/7/files`]: [CHANGED_FILE],
  });
};

useMemoryMongo(database);

beforeEach(async () => {
  await WatermarkModel.deleteMany({});

  coderTasks.mockClear();
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("Opening pull requests for findings", () => {
  it("doesn't ask for the coder agent's GitHub account when runs open no pull requests", async () => {
    const coderGitHub = createCoderGitHub(false);

    stubAssessment();

    await connectAgents(
      createMockModels(() => NO_LOGIN),
      coderGitHub,
    );

    stubMergedPullRequest();

    const schedule = await scheduleMergeTests({ url: SITE_URL });

    expect(schedule.actions).toEqual([]);
    expect(coderGitHub.authorize).not.toHaveBeenCalled();

    await schedule.end();
  });

  it("asks for the coder agent's GitHub account when the schedule is proposed", async () => {
    const coderGitHub = createCoderGitHub(false);

    stubAssessment();

    await connectAgents(
      createMockModels(() => NO_LOGIN),
      coderGitHub,
    );

    stubMergedPullRequest();

    const schedule = await scheduleMergeTests({
      url: SITE_URL,
      openPullRequest: true,
    });

    expect(schedule.actions).toEqual([
      expect.objectContaining({
        provider: "github",
        url: CODER_INSTALL_URL,
        origin: expect.objectContaining({ executor: CODER_AGENT_NAME }),
      }),
    ]);

    await schedule.end();
  });

  it("has the coder agent open a pull request fixing a run's findings", async () => {
    stubAssessment({ report: REPORT_WITH_FINDINGS });

    await connectAgents(
      createMockModels(() => NO_LOGIN, { assessFix: () => FIXABLE }),
      createCoderGitHub(true),
    );

    stubMergedPullRequest();

    const schedule = await scheduleMergeTests({
      url: SITE_URL,
      openPullRequest: true,
    });

    const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();
    const artifacts = await run.result();

    expect(artifactText(artifacts, "security-report.md")).toBe(
      REPORT_WITH_FINDINGS,
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(CODER_REPORT);

    const [coderTask] = coderTasks.mock.calls[0]!;

    expect(coderTask.input).toEqual({
      repository: REPOSITORY,
      baseBranch: "main",
      model: "gpt-6.1-sol",
    });

    expect(coderTask.text).toContain("Reflected XSS in coupon field");
    expect(coderTask.text).toContain(CHANGED_FILE.filename);

    await schedule.end();
  });

  it("opens no pull request when the findings can't be fixed in code", async () => {
    stubAssessment({ report: REPORT_WITH_FINDINGS });

    await connectAgents(
      createMockModels(() => NO_LOGIN),
      createCoderGitHub(true),
    );

    stubMergedPullRequest();

    const schedule = await scheduleMergeTests({
      url: SITE_URL,
      openPullRequest: true,
    });

    const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();

    expect(artifactText(await run.result(), "pull-request.md")).toBe(
      "No pull request was opened: The report has no findings.",
    );

    expect(coderTasks).not.toHaveBeenCalled();

    await schedule.end();
  });

  it("still completes the run when the coder agent fails", async () => {
    coderTasks.mockRejectedValueOnce(new Error("Can't push to acme/shop."));

    stubAssessment({ report: REPORT_WITH_FINDINGS });

    await connectAgents(
      createMockModels(() => NO_LOGIN, { assessFix: () => FIXABLE }),
      createCoderGitHub(true),
    );

    stubMergedPullRequest();

    const schedule = await scheduleMergeTests({
      url: SITE_URL,
      openPullRequest: true,
    });

    const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();
    const artifacts = await run.result();

    expect(artifactText(artifacts, "security-report.md")).toBe(
      REPORT_WITH_FINDINGS,
    );

    expect(artifactText(artifacts, "pull-request.md")).toContain(
      "Can't push to acme/shop.",
    );

    await schedule.end();
  });
});
