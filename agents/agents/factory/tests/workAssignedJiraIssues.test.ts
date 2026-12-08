import { DEFAULT_MODEL } from "@agentjam/lib-models";
import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type TriggerEvent,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  WORK_ASSIGNED_JIRA_ISSUES_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { CODER_AGENT_NAME } from "../src/coder/constants.js";
import { database } from "../src/database/models.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../src/github/constants.js";
import { IncidentModel } from "../src/incidents/models.js";
import { JiraWatchModel } from "../src/jira/models.js";
import { JiraServices } from "../src/jira/services.js";
import type {
  JiraChangelogItem,
  JiraHistory,
  JiraSearchIssue,
} from "../src/jira/types.js";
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

const SITE = "acme.atlassian.net";

const CLOUD_ID = "cloud-acme";

const SITE_API = `/ex/jira/${CLOUD_ID}/rest/api`;

const REPOSITORY = "acme/shop";

const ISSUE_URL = `https://${SITE}/browse/SHOP-12`;

const ISSUE_DESCRIPTION = "Gift cards should be accepted at checkout.";

const PRODUCT_COMMENT = "Gift cards can't be combined with coupons.";

const BOT_ACCOUNT_ID = "557058:factory-bot";

const TRANSITIONS = [
  { id: "21", name: "Start progress", to: { name: "In Progress" } },
  { id: "31", name: "Send to review", to: { name: "In Review" } },
];

let agents: Agent[];
let requester: Agent;
let coder: ReturnType<typeof createFakeCoder>;

const connectAgents = async () => {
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

  const model = createMockModel();

  agents = [
    requester,
    await factoryHandle.connect(AgentServices.connection(() => model)),
    await coderHandle.connect({ onTask: coder.onTask }),
  ];
};

const minutesFromNow = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

const history = (
  id: string,
  item: Partial<JiraChangelogItem>,
  created = minutesFromNow(1),
): JiraHistory => ({
  id,
  created,
  items: [
    {
      field: "labels",
      from: null,
      fromString: null,
      to: null,
      toString: null,
      ...item,
    },
  ],
});

const labeledFactory = (id: string, created?: string) =>
  history(id, { fromString: "backend", toString: "backend factory" }, created);

const assigned = (id: string, accountId: string, created: string) =>
  history(
    id,
    { field: "assignee", to: accountId, toString: "Factory Bot" },
    created,
  );

const searchIssue = (
  key: string,
  histories: JiraHistory[],
): JiraSearchIssue => ({
  id: key.replace("SHOP-", "100"),
  key,
  fields: { summary: "Accept gift cards at checkout" },
  changelog: { histories },
});

const jiraIssue = (statusCategory = "new") => ({
  id: "10012",
  key: "SHOP-12",
  fields: {
    summary: "Accept gift cards at checkout",
    description: ISSUE_DESCRIPTION,
    status: { name: "To Do", statusCategory: { key: statusCategory } },
    comment: {
      comments: [{ author: { displayName: "Dana" }, body: PRODUCT_COMMENT }],
    },
  },
});

const stubJira = (
  issues: JiraSearchIssue[],
  overrides: Record<string, StubbedResponse> = {},
) =>
  stubFetch({
    "GET /oauth/token/accessible-resources": [
      { id: CLOUD_ID, url: `https://${SITE}`, name: "Acme" },
    ],
    [`POST ${SITE_API}/3/search/jql`]: { issues },
    [`GET ${SITE_API}/2/issue/SHOP-12`]: jiraIssue(),
    [`POST ${SITE_API}/2/issue/SHOP-12/comment`]: { id: "9001" },
    [`GET ${SITE_API}/3/issue/SHOP-12/transitions`]: {
      transitions: TRANSITIONS,
    },
    [`POST ${SITE_API}/3/issue/SHOP-12/transitions`]: {},
    ...overrides,
  });

const scheduleJiraWork = (
  config: Record<string, unknown> = {
    site: SITE,
    project: "SHOP",
    label: "factory",
  },
) =>
  requester.schedule(AGENT_ADDRESS, "Work the SHOP issues labeled factory", {
    skill: WORK_ASSIGNED_JIRA_ISSUES_SKILL_NAME,
    input: { repository: REPOSITORY },
    trigger: { name: ISSUE_ASSIGNED_TRIGGER_NAME, config },
  });

const firstRunArtifacts = async (
  schedule: Awaited<ReturnType<typeof scheduleJiraWork>>,
) => {
  const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();

  return run.result();
};

const requestsTo = (
  requested: ReturnType<typeof stubJira>,
  method: string,
  pathSuffix: string,
) =>
  requested
    .filter(
      (request) =>
        request.method === method && request.url.pathname.endsWith(pathSuffix),
    )
    .map(({ body }) => body);

useMemoryMongo(database);

beforeEach(async () => {
  agents = [];

  await Promise.all([
    IncidentModel.deleteMany({}),
    JiraWatchModel.deleteMany({}),
  ]);
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("Work Assigned Jira Issues", () => {
  it("opens a pull request for a newly labeled Jira issue, comments it and transitions it", async () => {
    await connectAgents();

    const requested = stubJira([
      searchIssue("SHOP-12", [
        labeledFactory("5001"),
        labeledFactory("5000", minutesFromNow(-60)),
      ]),
    ]);

    const schedule = await scheduleJiraWork();
    const artifacts = await firstRunArtifacts(schedule);

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    const [search] = requestsTo(requested, "POST", "/search/jql");

    expect(search).toMatchObject({
      jql: expect.stringMatching(
        /^project = "SHOP" AND updated >= -\d+m AND \(labels = "factory"\) ORDER BY updated ASC$/,
      ),
      expand: "changelog",
    });

    const [pullRequest] = coder.pullRequests();

    expect(pullRequest?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      draft: false,
      linkIssue: { url: ISSUE_URL, closes: false },
      monitorCi: true,
    });

    expect(pullRequest?.text).toContain(ISSUE_DESCRIPTION);
    expect(pullRequest?.text).toContain(PRODUCT_COMMENT);

    expect(requestsTo(requested, "POST", "/comment")).toEqual([
      {
        body: "AgentJam's factory agent opened https://github.com/acme/shop/pull/8 for this issue.",
      },
    ]);

    expect(requestsTo(requested, "POST", "/transitions")).toEqual([
      { transition: { id: "21" } },
      { transition: { id: "31" } },
    ]);

    await expect(
      IncidentModel.findOne({ sourceKeys: `jira:${SITE}/SHOP-12` }).lean(),
    ).resolves.toMatchObject({
      source: "issue",
      status: "fixed",
      issueUrl: ISSUE_URL,
    });

    await schedule.end();

    expect(coder.pullRequests()).toHaveLength(1);
  });

  it("opens no pull request for a done issue", async () => {
    await connectAgents();

    stubJira([searchIssue("SHOP-12", [labeledFactory("5001")])], {
      [`GET ${SITE_API}/2/issue/SHOP-12`]: jiraIssue("done"),
    });

    const schedule = await scheduleJiraWork();

    expect(
      artifactText(await firstRunArtifacts(schedule), "pull-request.md"),
    ).toBe(`No pull request was opened, since ${ISSUE_URL} is closed.`);

    expect(coder.onTask).not.toHaveBeenCalled();

    await schedule.end();
  });

  it("still opens the pull request when the workflow has no matching transition", async () => {
    await connectAgents();

    stubJira([searchIssue("SHOP-12", [labeledFactory("5001")])], {
      [`GET ${SITE_API}/3/issue/SHOP-12/transitions`]: { transitions: [] },
    });

    const schedule = await scheduleJiraWork();

    const report = artifactText(
      await firstRunArtifacts(schedule),
      "pull-request.md",
    );

    expect(report).toContain(PULL_REQUEST_REPORT);
    expect(report).toContain('SHOP-12 has no transition to "In Progress"');
    expect(coder.pullRequests()).toHaveLength(1);

    await schedule.end();
  });

  it("rejects a schedule whose config names neither a label nor an assignee", async () => {
    await connectAgents();

    await expect(
      scheduleJiraWork({ site: SITE, project: "SHOP" }),
    ).rejects.toThrow(TaskRejectedError);
  });
});

describe("The Jira issue_assigned trigger", () => {
  it("fires assignments to the configured account since its watermark, oldest first", async () => {
    await JiraWatchModel.create({
      scheduleId: "schedule-1",
      site: SITE,
      since: new Date(Date.now() - 3_600_000),
      checkedAt: new Date(Date.now() - 600_000),
    });

    const requested = stubJira([
      searchIssue("SHOP-12", [
        assigned("6003", BOT_ACCOUNT_ID, minutesFromNow(-1)),
        assigned("6002", "557058:someone-else", minutesFromNow(-2)),
        assigned("6001", BOT_ACCOUNT_ID, minutesFromNow(-30)),
      ]),
      searchIssue("SHOP-13", [
        assigned("6004", BOT_ACCOUNT_ID, minutesFromNow(-5)),
      ]),
    ]);

    const fired: TriggerEvent[] = [];

    const activation = await JiraServices.watchAssignedIssues(
      {
        id: "schedule-1",
        from: "alice",
        principal: "alice@example.com",
        text: "Work the SHOP issues assigned to the factory bot",
        skill: WORK_ASSIGNED_JIRA_ISSUES_SKILL_NAME,
        trigger: ISSUE_ASSIGNED_TRIGGER_NAME,
        config: {
          site: SITE,
          project: "SHOP",
          assigneeAccountId: BOT_ACCOUNT_ID,
        },
      },
      {
        fire: async (event) => {
          fired.push(event);
        },
        credentials: vi.fn().mockResolvedValue("atlassian-test-token"),
        account: async () => undefined,
        connectionFetch: () => fetch,
        connectionConfig: async () => ({}),
      },
    );

    await vi.waitFor(async () => {
      const watch = await JiraWatchModel.findOne({
        scheduleId: "schedule-1",
      }).lean();

      expect(watch?.checkedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    });

    await activation.stop?.({ reason: "handover" });

    expect(fired.map(({ id }) => id)).toEqual([
      `${SITE}:SHOP-13@6004`,
      `${SITE}:SHOP-12@6003`,
    ]);

    expect(requestsTo(requested, "POST", "/search/jql")[0]).toMatchObject({
      jql: expect.stringContaining(`(assignee = "${BOT_ACCOUNT_ID}")`),
    });
  });
});
