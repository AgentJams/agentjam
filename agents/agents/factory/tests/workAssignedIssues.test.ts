import { DEFAULT_MODEL } from "@agentjam/lib-models";
import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type TriggerContext,
  type TriggerEvent,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  WORK_ASSIGNED_ISSUES_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { CODER_AGENT_NAME } from "../src/coder/constants.js";
import { database } from "../src/database/models.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../src/github/constants.js";
import { GitHubServices } from "../src/github/services.js";
import type { GitHubIssue } from "../src/github/types.js";
import { IncidentModel } from "../src/incidents/models.js";
import { WatermarkModel } from "../src/watermarks/models.js";
import {
  artifactText,
  createAccount,
  createFakeCoder,
  createMockModel,
  PULL_REQUEST_REPORT,
  stubFetch,
  type StubbedResponse,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  githubOAuth: {
    provider: "github",
    scopes: ["repo", "project"],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
  atlassianOAuth: {
    provider: "atlassian",
    scopes: ["read:jira-work"],
    authorize: async () => undefined,
    token: async () => "atlassian-test-token",
    release: async () => {},
    watch: () => () => {},
  },
  sentryOAuth: {
    provider: "sentry",
    scopes: ["event:read"],
    authorize: async () => undefined,
    token: async () => "sentry-test-token",
    release: async () => {},
    watch: () => () => {},
  },
  pagerDutyOAuth: {
    provider: "pagerduty",
    scopes: ["incidents.read"],
    authorize: async () => undefined,
    token: async () => "pagerduty-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

const REPOSITORY = "acme/shop";

const REPOSITORY_ID = 42;

const WATERMARK_KEY = "alice/schedule-1";

const ISSUE_SCHEDULE: TriggerSchedule = {
  id: "schedule-1",
  from: "alice",
  principal: "alice@example.com",
  text: "Work the issues labeled factory",
  skill: WORK_ASSIGNED_ISSUES_SKILL_NAME,
  trigger: ISSUE_ASSIGNED_TRIGGER_NAME,
  config: { repository: REPOSITORY, label: "factory" },
};

const PRINCIPAL = "guest:alice";

const ISSUE_URL = "https://github.com/acme/shop/issues/12";

const PULL_REQUEST_URL = "https://github.com/acme/shop/pull/8";

const ISSUE_BODY = "Gift cards should be accepted at checkout.";

const MAINTAINER_COMMENT = "Keep the existing coupon API unchanged.";

const PROJECT = { owner: "acme", number: 3 };

const STATUS_OPTIONS = [
  { id: "status-in-progress", name: "In Progress" },
  { id: "status-in-review", name: "In Review" },
];

let agents: Agent[];
let requester: Agent;
let coder: ReturnType<typeof createFakeCoder>;

const connectAgents = async (model = createMockModel()) => {
  const network = new MemoryRelay();

  coder = createFakeCoder(createAccount("github"));

  const factoryHandle = await create({
    name: AGENT_ADDRESS,
    network,
    ...AgentServices.profile(),
  });

  const coderHandle = await create({
    name: CODER_AGENT_NAME,
    network,
    skills: coder.skills,
  });

  requester = await (await create({ name: "alice", network })).connect();

  agents = [
    requester,
    await factoryHandle.connect(AgentServices.connection(() => model)),
    await coderHandle.connect({ onTask: coder.onTask }),
  ];
};

const issue = (number: number, state: GitHubIssue["state"] = "open") => ({
  number,
  node_id: `I_${number}`,
  title: "Accept gift cards at checkout",
  body: ISSUE_BODY,
  html_url: `https://github.com/${REPOSITORY}/issues/${number}`,
  state,
  labels: [{ name: "factory" }],
});

const minutesFromNow = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

const labeled = (
  id: number,
  number: number,
  label = "factory",
  createdAt = minutesFromNow(1),
) => ({
  id,
  event: "labeled",
  created_at: createdAt,
  issue: issue(number),
  label: { name: label },
});

const projectGraphQL = (body: { query: string }) => {
  if (body.query.includes("addProjectV2ItemById")) {
    return { data: { addProjectV2ItemById: { item: { id: "PVTI_12" } } } };
  }

  if (body.query.includes("updateProjectV2ItemFieldValue")) {
    return {
      data: {
        updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_12" } },
      },
    };
  }

  return {
    data: {
      repositoryOwner: {
        projectV2: {
          id: "PVT_3",
          field: { id: "PVTSSF_status", options: STATUS_OPTIONS },
        },
      },
    },
  };
};

const stubGitHub = (
  events: object[],
  overrides: Record<string, StubbedResponse> = {},
) =>
  stubFetch({
    [`GET /repos/${REPOSITORY}`]: {
      id: REPOSITORY_ID,
      full_name: REPOSITORY,
      default_branch: "main",
    },
    [`GET /repos/${REPOSITORY}/issues/events`]: events,
    [`GET /repos/${REPOSITORY}/issues/12`]: issue(12),
    [`GET /repos/${REPOSITORY}/issues/12/comments`]: [
      {
        html_url: `${ISSUE_URL}#issuecomment-1`,
        body: MAINTAINER_COMMENT,
        user: { login: "maintainer" },
      },
    ],
    [`POST /repos/${REPOSITORY}/issues/12/comments`]: {
      html_url: `${ISSUE_URL}#issuecomment-2`,
    },
    "POST /graphql": projectGraphQL,
    ...overrides,
  });

const scheduleIssueWork = (
  config: Record<string, unknown> = {
    repository: REPOSITORY,
    label: "factory",
  },
  input: Record<string, unknown> = { project: PROJECT },
) =>
  requester.schedule(AGENT_ADDRESS, "Work the issues labeled factory", {
    skill: WORK_ASSIGNED_ISSUES_SKILL_NAME,
    input,
    trigger: { name: ISSUE_ASSIGNED_TRIGGER_NAME, config },
  });

const firstRunArtifacts = async (
  schedule: Awaited<ReturnType<typeof scheduleIssueWork>>,
) => {
  const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();

  return run.result();
};

const issueComments = (requested: ReturnType<typeof stubGitHub>) =>
  requested
    .filter(
      ({ method, url }) =>
        method === "POST" && url.pathname.endsWith("/comments"),
    )
    .map(({ body }) => body);

const statusUpdates = (requested: ReturnType<typeof stubGitHub>) =>
  requested
    .filter(({ body }) =>
      String((body as { query?: string })?.query).includes(
        "updateProjectV2ItemFieldValue",
      ),
    )
    .map(
      ({ body }) =>
        (body as { variables: { option: string } }).variables.option,
    );

useMemoryMongo(database);

beforeEach(async () => {
  agents = [];

  await Promise.all([
    IncidentModel.deleteMany({}),
    WatermarkModel.deleteMany({}),
  ]);
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("Work Assigned Issues", () => {
  it("opens a pull request for a newly labeled issue, comments it and moves the card", async () => {
    await connectAgents();

    const requested = stubGitHub([
      labeled(903, 12),
      labeled(902, 13, "question"),
      labeled(901, 14, "factory", minutesFromNow(-60)),
    ]);

    const schedule = await scheduleIssueWork();
    const artifacts = await firstRunArtifacts(schedule);

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    const [pullRequest] = coder.pullRequests();

    expect(pullRequest?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      draft: false,
      linkIssue: { url: ISSUE_URL, closes: true },
      monitorCi: true,
    });

    expect(coder.reviewMonitors()).toEqual([
      expect.objectContaining({
        config: {
          repository: REPOSITORY,
          pullRequest: 8,
          model: DEFAULT_MODEL,
          monitorCi: true,
        },
      }),
    ]);

    expect(pullRequest?.text).toContain(ISSUE_BODY);
    expect(pullRequest?.text).toContain(MAINTAINER_COMMENT);

    expect(issueComments(requested)).toEqual([
      {
        body: `AgentJam's factory agent opened ${PULL_REQUEST_URL} for this issue.`,
      },
    ]);

    expect(statusUpdates(requested)).toEqual([
      "status-in-progress",
      "status-in-review",
    ]);

    await expect(
      IncidentModel.findOne({ sourceKeys: `github:${REPOSITORY}#12` }).lean(),
    ).resolves.toMatchObject({
      principal: PRINCIPAL,
      source: "issue",
      status: "fixed",
      issueUrl: ISSUE_URL,
      pullRequestUrl: PULL_REQUEST_URL,
    });

    await schedule.end();

    expect(coder.pullRequests()).toHaveLength(1);
  });

  it("works an issue assigned to the configured user, without a project", async () => {
    await connectAgents();

    const requested = stubGitHub([
      {
        id: 904,
        event: "assigned",
        created_at: minutesFromNow(1),
        issue: issue(12),
        assignee: { login: "Factory-Bot" },
      },
    ]);

    const schedule = await scheduleIssueWork(
      { repository: REPOSITORY, assignee: "factory-bot" },
      { baseBranch: "develop", draft: true },
    );

    await firstRunArtifacts(schedule);

    expect(coder.pullRequests()[0]?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      baseBranch: "develop",
      draft: true,
      linkIssue: { url: ISSUE_URL, closes: true },
      monitorCi: true,
    });

    expect(statusUpdates(requested)).toEqual([]);

    await schedule.end();
  });

  it("opens no pull request for a closed issue", async () => {
    await connectAgents();

    stubGitHub([labeled(903, 12)], {
      [`GET /repos/${REPOSITORY}/issues/12`]: issue(12, "closed"),
    });

    const schedule = await scheduleIssueWork();

    expect(
      artifactText(await firstRunArtifacts(schedule), "pull-request.md"),
    ).toBe(`No pull request was opened, since ${ISSUE_URL} is closed.`);

    expect(coder.onTask).not.toHaveBeenCalled();

    await schedule.end();
  });

  it("comments instead of opening a pull request for a problem the factory already handles", async () => {
    const openIncident = await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "bug_report",
      sourceKeys: ["email:<gift-cards@mail.example.com>"],
      title: "Gift cards are refused at checkout",
      status: "fixing",
      pullRequestUrl: PULL_REQUEST_URL,
    });

    await connectAgents(
      createMockModel(() => ({
        duplicateOf: openIncident._id.toString(),
        reason: "Both ask for gift cards at checkout.",
      })),
    );

    const requested = stubGitHub([labeled(903, 12)]);
    const schedule = await scheduleIssueWork();
    const artifacts = await firstRunArtifacts(schedule);

    expect(artifactText(artifacts, "pull-request.md")).toContain(
      `${PULL_REQUEST_URL} already fixes this incident`,
    );

    expect(issueComments(requested)).toEqual([
      {
        body: `AgentJam's factory agent is already handling this problem in ${PULL_REQUEST_URL}.`,
      },
    ]);

    expect(coder.onTask).not.toHaveBeenCalled();

    await schedule.end();
  });

  it("still opens the pull request when the card can't move", async () => {
    await connectAgents();

    stubGitHub([labeled(903, 12)], {
      "POST /graphql": { errors: [{ message: "Resource not accessible" }] },
    });

    const schedule = await scheduleIssueWork();

    const report = artifactText(
      await firstRunArtifacts(schedule),
      "pull-request.md",
    );

    expect(report).toContain(PULL_REQUEST_REPORT);
    expect(report).toContain(`Couldn't move ${REPOSITORY}#12's card`);
    expect(coder.pullRequests()).toHaveLength(1);

    await schedule.end();
  });

  it("refuses to run as a one-off task", async () => {
    await connectAgents();

    await expect(
      requester.propose(AGENT_ADDRESS, "Work issue 12", {
        skill: WORK_ASSIGNED_ISSUES_SKILL_NAME,
        input: {},
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});

const triggerContext = (fired: TriggerEvent[]): TriggerContext => ({
  fire: async (event) => {
    fired.push(event);
  },
  credentials: vi.fn().mockResolvedValue("gh-test-token"),
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

describe("The issue_assigned trigger", () => {
  it("resumes from the watermark stored in MongoDB, firing assignments made while it was offline once", async () => {
    await WatermarkModel.create({
      _id: WATERMARK_KEY,
      watermark: {
        since: new Date(Date.now() - 3_600_000).toISOString(),
        etag: null,
        cursor: 901,
      },
      updatedAt: new Date(),
    });

    stubGitHub([
      labeled(903, 12, "factory", minutesFromNow(-1)),
      labeled(902, 13, "Factory", minutesFromNow(-2)),
      labeled(901, 14, "factory", minutesFromNow(-3)),
    ]);

    const fired: TriggerEvent[] = [];

    const activation =
      await GitHubServices.assignedIssueTrigger().onScheduleActive(
        ISSUE_SCHEDULE,
        triggerContext(fired),
      );

    await vi.waitFor(async () => {
      const stored = await WatermarkModel.findById(WATERMARK_KEY).lean();

      expect(stored?.watermark.cursor).toBe(903);
    });

    await activation?.stop?.({ reason: "handover" });

    expect(fired.map(({ id }) => id)).toEqual([
      `github:${REPOSITORY_ID}#13@902`,
      `github:${REPOSITORY_ID}#12@903`,
    ]);

    expect(fired[0]?.data).toEqual({
      repository: REPOSITORY,
      repositoryId: REPOSITORY_ID,
      number: 13,
      title: "Accept gift cards at checkout",
      url: `https://github.com/${REPOSITORY}/issues/13`,
      action: "labeled",
      label: "Factory",
    });
  });

  it("polls every minute unless the schedule sets another interval", async () => {
    stubGitHub([]);

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const activation =
      await GitHubServices.assignedIssueTrigger().onScheduleActive(
        ISSUE_SCHEDULE,
        triggerContext([]),
      );

    await vi.waitFor(() =>
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000),
    );

    await activation?.stop?.({ reason: "ended" });
    setTimeoutSpy.mockRestore();
  });

  it("clears watermarks of schedules that stopped polling a month ago", async () => {
    const indexes = await WatermarkModel.collection.indexes();

    expect(indexes).toContainEqual(
      expect.objectContaining({
        key: { updatedAt: 1 },
        expireAfterSeconds: 30 * 24 * 60 * 60,
      }),
    );
  });
});
