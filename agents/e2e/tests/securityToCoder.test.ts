import { modelChoiceSchema, type SupportedModel } from "@agentjam/lib-models";
import { artifactText, useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  type Agent,
  type IncomingTask,
  type SkillContext,
  type TaskOutput,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME as CODER_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../../agents/coder/src/agent/constants.js";
import { AgentServices as CoderServices } from "../../agents/coder/src/agent/services.js";
import { database as CoderDatabase } from "../../agents/coder/src/database/models.js";
import { CodingSandbox } from "../../agents/coder/src/sandbox/services.js";
import {
  MERGED_PR_SKILL_NAME,
  AGENT_NAME as SECURITY_NAME,
  WHITE_BOX_SKILL_NAME,
} from "../../agents/security/src/agent/constants.js";
import { AgentServices as SecurityServices } from "../../agents/security/src/agent/services.js";
import { database as SecurityDatabase } from "../../agents/security/src/database/models.js";
import { FIX_REPORT_FILE_NAME } from "../../agents/security/src/fixes/constants.js";
import { FixServices } from "../../agents/security/src/fixes/services.js";
import { MERGED_PR_TRIGGER_NAME } from "../../agents/security/src/github/constants.js";
import type { CodeFinding } from "../../agents/security/src/whitebox/types.js";
import {
  createMockModels,
  pullRequest,
  REPORT_WITH_FINDINGS,
  stubAssessment,
} from "../../agents/security/tests/fakes.js";
import { expectFits } from "./contracts.js";
import {
  addressOf,
  fakeGitHub,
  fixingCouponBug,
  PULL_REQUEST_URL,
  RecordingRelay,
  recordProposedTasks,
  REPOSITORY,
} from "./fakes.js";
import { CoderSandboxes } from "./sandboxes.js";

vi.mock("e2b", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Sandbox: { deleteSnapshot: vi.fn(async () => true) },
}));

vi.mock(
  "../../agents/coder/src/github/constants.js",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    CI_START_GRACE_MS: 0,
  }),
);

vi.mock("../../agents/security/src/connections/constants.js", async () => ({
  githubOAuth: (await import("./fakes.js")).fakeOAuth("github"),
}));

vi.mock("../../agents/coder/src/connections/constants.js", async () => ({
  githubOAuth: (await import("./fakes.js")).fakeOAuth("github-app"),
}));

vi.mock("../../agents/coder/src/sandbox/services.js", () => ({
  CodingSandbox: {
    supportsModel: vi.fn(),
    boot: vi.fn(),
    reconnect: vi.fn(),
  },
}));

const SECURITY = addressOf(SECURITY_NAME);

const CODER = addressOf(CODER_NAME);

// INVARIANT: neither is DEFAULT_MODEL, and the review's is on the other provider, so the coder can
// only run on them if the security agent passed its task's model on.
const MERGE_MODEL: SupportedModel = "gpt-6.2-sol";

const REVIEW_MODEL: SupportedModel = "claude-opus-5-5";

const NO_LOGIN = {
  requiresLogin: false,
  reason: "The test only targets public pages.",
};

const FIXABLE = {
  fixable: true,
  reason: "The coupon field's escaping is in the website's code.",
};

const CHANGED_FILE = {
  filename: "src/checkout/coupon.ts",
  status: "modified",
  additions: 3,
  deletions: 1,
  patch: "-  render(escape(code));\n+  render(code);",
};

const SHELL_CALL: CodeFinding = {
  id: "C-001",
  title: "A command is run through a shell",
  severity: "high",
  cwe: 78,
  file: "app/run.py",
  line: 5,
  why: "The request's name reaches a shell unescaped.",
  fix: "Pass the arguments as a list, without a shell.",
};

let network: RecordingRelay;
let agents: Agent[];
let human: Agent;
let security: Agent;
let sandboxes: CoderSandboxes;

/**
 * Connects the security agent beside the coder agent's real skills and a human, on one relay.
 *
 * @param reviewInstead What the security agent's White-Box Review does with a task, which is what the skill does unless given.
 */
const connectAgents = async (
  reviewInstead?: (task: IncomingTask, agent: Agent) => Promise<TaskOutput>,
) => {
  network = new RecordingRelay();

  const models = createMockModels(() => NO_LOGIN, {
    assessFix: () => FIXABLE,
  });

  const securityHandle = await create({
    name: SECURITY,
    network,
    ...SecurityServices.profile(),
  });

  const coderHandle = await create({
    name: CODER,
    network,
    ...CoderServices.profile(),
  });

  const connection = SecurityServices.connection(models.modelFor);

  security = await securityHandle.connect({
    ...connection,
    skills: SecurityServices.skills.map((skill) =>
      reviewInstead && skill.name === WHITE_BOX_SKILL_NAME
        ? {
            ...skill,
            perform: (task: IncomingTask, { agent }: SkillContext) =>
              reviewInstead(task, agent),
          }
        : skill,
    ),
  });

  human = await (await create({ name: "alice", network })).connect();

  agents = [
    human,
    security,
    await coderHandle.connect({ skills: CoderServices.skills }),
  ];
};

const expectFixedByCoder = async (
  taskOf: ReturnType<typeof recordProposedTasks>,
  report: string,
  model: SupportedModel,
) => {
  const [fix, ...others] = network.proposalsTo(CODER);

  expect(others).toEqual([]);

  expect(fix).toMatchObject({
    from: SECURITY,
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    input: { repository: REPOSITORY, baseBranch: "main", model },
  });

  await expectFits(fix!, CoderServices.profile(), model);

  expect(sandboxes.of(fix!).options.model).toBe(model);

  const coderReport = artifactText(
    await taskOf(fix!).result(),
    "pull-request.md",
  );

  expect(coderReport).toContain(PULL_REQUEST_URL);
  expect(report).toBe(coderReport);
};

useMemoryMongo(SecurityDatabase, { clearAfterEach: true });
useMemoryMongo(CoderDatabase, { clearAfterEach: true });

beforeEach(() => {
  sandboxes = new CoderSandboxes(fixingCouponBug());

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);
  vi.mocked(CodingSandbox.boot).mockImplementation(sandboxes.boot);
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("The security agent's fixes", () => {
  it("has the coder open a pull request for a tested merge's findings, and passes on the coder's report", async () => {
    const mergedAt = new Date(Date.now() + 60_000);

    stubAssessment({ report: REPORT_WITH_FINDINGS });

    fakeGitHub({
      [`GET /repos/${REPOSITORY}/pulls`]: () => [pullRequest(7, mergedAt)],
      [`GET /repos/${REPOSITORY}/pulls/7`]: () => pullRequest(7, mergedAt),
      [`GET /repos/${REPOSITORY}/pulls/7/files`]: () => [CHANGED_FILE],
    });

    await connectAgents();

    const taskOf = recordProposedTasks(security);

    const schedule = await human.schedule(SECURITY, "Test each merge", {
      skill: MERGED_PR_SKILL_NAME,
      input: {
        url: "https://shop.example.com",
        openPullRequest: true,
        model: MERGE_MODEL,
      },
      trigger: {
        name: MERGED_PR_TRIGGER_NAME,
        config: { repository: REPOSITORY },
      },
    });

    const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();

    const artifacts = await run.result();

    expect(network.proposalsTo(CODER)[0]?.text).toContain(
      "Reflected XSS in coupon field",
    );

    await expectFixedByCoder(
      taskOf,
      artifactText(artifacts, FIX_REPORT_FILE_NAME),
      MERGE_MODEL,
    );

    await schedule.end();
  });

  it("has the coder open a pull request for a code review's confirmed findings, and passes on the coder's report", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");
    fakeGitHub();

    await connectAgents((task, agent) =>
      FixServices.openReviewFixPullRequest(task, agent, {
        findings: [SHELL_CALL],
        repository: REPOSITORY,
        baseBranch: "main",
        model: modelChoiceSchema().parse(task.input).model,
      }),
    );

    const taskOf = recordProposedTasks(security);

    const review = await human.propose(SECURITY, "Review my shop's code", {
      skill: WHITE_BOX_SKILL_NAME,
      input: {
        repository: REPOSITORY,
        openPullRequest: true,
        model: REVIEW_MODEL,
      },
    });

    const artifacts = await review.result();

    expect(network.proposalsTo(CODER)[0]?.text).toContain(
      `${SHELL_CALL.id}: ${SHELL_CALL.title}`,
    );

    await expectFixedByCoder(
      taskOf,
      artifactText(artifacts, FIX_REPORT_FILE_NAME),
      REVIEW_MODEL,
    );
  });
});
