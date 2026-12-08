import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  type Agent,
  type JsonObject,
} from "@agentjam/sdk";
import { SandboxUnreachableError } from "e2b";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { implementChangeInputSchema } from "../src/agent/skills/implementChange.js";
import { TaskCheckpointModel } from "../src/checkpoints/models.js";
import { ConversationCommands } from "../src/conversations/commands.js";
import { database } from "../src/database/models.js";
import { GitHubServices } from "../src/github/services.js";
import {
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_DESCRIPTIONS_DIRECTORY,
  PULL_REQUEST_FILE_PATH,
  PULL_REQUESTS_FILE_PATH,
} from "../src/pi/constants.js";
import { ReviewWatchServices } from "../src/reviews/services.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import type { CodingRunOptions } from "../src/sandbox/types.js";
import type { SplitPullRequest } from "../src/splits/types.js";
import { LEDGER_FILE_PATH } from "../src/task/constants.js";
import {
  fakeSandbox,
  REPOSITORY,
  textArtifact,
  USER,
  type FakeSandbox,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github-app",
    scopes: [],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

vi.mock("../src/sandbox/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SANDBOX_RECONNECT_DELAY_MS: 0,
}));

vi.mock("../src/conversations/commands.js");

vi.mock("../src/credentials/commands.js");

vi.mock("../src/reviews/commands.js");

vi.mock("../src/sandbox/services.js", () => ({
  CodingSandbox: {
    supportsModel: vi.fn(),
    boot: vi.fn(),
    reconnect: vi.fn(),
    adopt: vi.fn(),
  },
}));

vi.mock("../src/snapshots/services.js", () => ({
  RepoSnapshotServices: {
    claim: async () => undefined,
    replace: async () => {},
  },
}));

const REFACTOR_DESCRIPTION = `${PULL_REQUEST_DESCRIPTIONS_DIRECTORY}/refactor.md`;
const FEATURE_DESCRIPTION = `${PULL_REQUEST_DESCRIPTIONS_DIRECTORY}/feature.md`;

const ROWS = [
  { id: "r1", text: "The coupon parser lives in its own module" },
  { id: "r2", text: "Coupon codes are trimmed before they are looked up" },
];

const pullRequestUrl = (number: number) =>
  `https://github.com/acme/widgets/pull/${number}`;

const constructManifest = (branch: string) => ({
  pullRequests: [
    {
      id: "refactor",
      branch: `${branch}-refactor`,
      base: "base",
      title: "Extract the coupon parser",
      descriptionPath: REFACTOR_DESCRIPTION,
      rows: ["r1"],
    },
    {
      id: "feature",
      branch: `${branch}-feature`,
      base: "refactor",
      title: "Trim coupon codes",
      descriptionPath: FEATURE_DESCRIPTION,
      rows: ["r2"],
    },
  ],
});

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;
let heads: Map<string, string>;
let taskBranch: string;
let sandbox: FakeSandbox;

const constructSplitSandbox = (
  branch: string,
  manifest: object | undefined,
) => {
  const split = fakeSandbox(
    {
      [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
      [PULL_REQUEST_BODY_FILE_PATH]: "One pull request.",
      [LEDGER_FILE_PATH]: JSON.stringify({ rows: ROWS }),
      [REFACTOR_DESCRIPTION]: "Extracts the coupon parser.",
      [FEATURE_DESCRIPTION]: "Trims coupon codes.",
      ...(manifest && { [PULL_REQUESTS_FILE_PATH]: JSON.stringify(manifest) }),
    },
    { commitCount: 1, summary: "Split the change in two." },
  );

  heads = new Map([
    [`${branch}-refactor`, "aaaa1111aaaa"],
    [`${branch}-feature`, "bbbb2222bbbb"],
  ]);

  split.branchHead.mockImplementation(
    async (head: string) => heads.get(head) ?? "head123",
  );

  split.pushBranch.mockImplementation(
    async (_token: string, head: string) => heads.get(head) ?? "head123",
  );

  return split;
};

const bootSplitSandbox = (
  manifestOf: (branch: string) => object | undefined = constructManifest,
  prepare: (booted: FakeSandbox) => void = () => {},
) =>
  vi.mocked(CodingSandbox.boot).mockImplementation(async (options) => {
    taskBranch = options.branch;
    sandbox = constructSplitSandbox(taskBranch, manifestOf(taskBranch));
    prepare(sandbox);

    return sandbox as unknown as CodingSandbox;
  });

const implementChange = async (input: JsonObject, follows?: string) => {
  const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    subscribe: false,
    ...(follows && { follows }),
    input: { repository: "acme/widgets", ...input },
  });

  return { task, artifacts: await task.result() };
};

const pushedBranches = () =>
  sandbox.pushBranch.mock.calls.map(([, branch, lease]) => [branch, lease]);

const openedPullRequests = () =>
  vi
    .mocked(GitHubServices.createPullRequest)
    .mock.calls.map(([, , opened]) => opened);

const parseInput = (input: object) =>
  implementChangeInputSchema.safeParse({
    repository: "acme/widgets",
    ...input,
  });

useMemoryMongo(database);

beforeEach(async () => {
  vi.resetAllMocks();
  await TaskCheckpointModel.deleteMany({});

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);
  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);
  vi.spyOn(GitHubServices, "findOpenPullRequest").mockResolvedValue(undefined);
  vi.spyOn(GitHubServices, "addLabels").mockResolvedValue();
  vi.spyOn(ReviewWatchServices, "subscribeRequester").mockResolvedValue(true);

  let opened = 11;

  vi.spyOn(GitHubServices, "createPullRequest").mockImplementation(async () => {
    opened += 1;

    return { number: opened, url: pullRequestUrl(opened) };
  });

  bootSplitSandbox();

  network = new MemoryRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  coder = await handle.connect({ skills: AgentServices.skills });
  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  await requester.close();
  await coder.close();
});

describe("Implement Change's maxPullRequests", () => {
  it("defaults to 1 and takes up to 8, only for new pull requests", () => {
    const withPullRequest = (maxPullRequests: number) =>
      parseInput({ maxPullRequests, pullRequest: 4 }).success;

    expect(parseInput({}).data?.maxPullRequests).toBe(1);
    expect(parseInput({ maxPullRequests: 8 }).success).toBe(true);
    expect(parseInput({ maxPullRequests: 9 }).success).toBe(false);
    expect(parseInput({ maxPullRequests: 0 }).success).toBe(false);
    expect(withPullRequest(2)).toBe(false);
    expect(withPullRequest(1)).toBe(true);
  });
});

describe("A change split into several pull requests", () => {
  it("pushes and opens each in the manifest's order, stacking each on the one it builds on", async () => {
    const { artifacts } = await implementChange({
      maxPullRequests: 2,
      labels: ["agentjam"],
      linkIssue: {
        url: "https://github.com/acme/widgets/issues/3",
        closes: true,
      },
    });

    expect(pushedBranches()).toEqual([
      [`${taskBranch}-refactor`, undefined],
      [`${taskBranch}-feature`, undefined],
    ]);

    expect(openedPullRequests()).toEqual([
      {
        title: "Extract the coupon parser",
        body: "Extracts the coupon parser.",
        head: `${taskBranch}-refactor`,
        base: "main",
        draft: false,
      },
      {
        title: "Trim coupon codes",
        body: "Stacked on #12.\n\nTrims coupon codes.\n\nCloses acme/widgets#3",
        head: `${taskBranch}-feature`,
        base: `${taskBranch}-refactor`,
        draft: false,
      },
    ]);

    expect(sandbox.push).not.toHaveBeenCalled();
    expect(GitHubServices.addLabels).toHaveBeenCalledTimes(2);

    expect(
      vi
        .mocked(ConversationCommands.record)
        .mock.calls.map(([recorded]) => [
          recorded.pullRequest,
          recorded.branch,
        ]),
    ).toEqual([
      [12, `${taskBranch}-refactor`],
      [13, `${taskBranch}-feature`],
    ]);

    expect(ReviewWatchServices.subscribeRequester).toHaveBeenCalledTimes(2);

    expect(JSON.parse(textArtifact(artifacts, "pull-request.json"))).toEqual({
      repository: "acme/widgets",
      number: 12,
      url: pullRequestUrl(12),
      branch: `${taskBranch}-refactor`,
    });

    expect(JSON.parse(textArtifact(artifacts, "pull-requests.json"))).toEqual({
      repository: "acme/widgets",
      pullRequests: [
        {
          id: "refactor",
          number: 12,
          url: pullRequestUrl(12),
          branch: `${taskBranch}-refactor`,
          baseBranch: "main",
        },
        {
          id: "feature",
          number: 13,
          url: pullRequestUrl(13),
          branch: `${taskBranch}-feature`,
          baseBranch: `${taskBranch}-refactor`,
        },
      ],
    });

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "Opened 2 pull requests, in the order they merge:\n\n" +
        `- [#12](${pullRequestUrl(12)}) Extract the coupon parser, into main\n` +
        `- [#13](${pullRequestUrl(13)}) Trim coupon codes, stacked on #12\n\n` +
        "A follow-up that names none of them opens a new pull request, so pass one's number as pullRequest to change it.",
    );
  });

  it("has each pull request reviewed blind against its own base and rows", async () => {
    bootSplitSandbox(constructManifest, (booted) => {
      booted.review.mockImplementation(async () => {
        const [switched] = booted.switchBranch.mock.calls.at(-1)!;
        const id = switched.endsWith("refactor") ? "r1" : "r2";

        return {
          summary: "Reviewed.",
          failure: undefined,
          acceptance: { rows: [{ id, met: true, reason: `${id} holds.` }] },
          review: undefined,
        };
      });
    });

    const { artifacts } = await implementChange({ maxPullRequests: 2 });

    expect(sandbox.switchBranch.mock.calls).toEqual([
      [`${taskBranch}-refactor`, "main"],
      [`${taskBranch}-feature`, `${taskBranch}-refactor`],
    ]);

    const judged = sandbox.writeFiles.mock.calls
      .flatMap(([files]) => files)
      .filter(({ path }) => path === LEDGER_FILE_PATH)
      .map(({ data }) =>
        (JSON.parse(data as string) as { rows: { id: string }[] }).rows.map(
          ({ id }) => id,
        ),
      );

    expect(judged).toEqual([["r1"], ["r2"], ["r1", "r2"]]);

    expect(JSON.parse(textArtifact(artifacts, "acceptance.json"))).toEqual({
      rows: [
        { id: "r1", met: true, reason: "r1 holds." },
        { id: "r2", met: true, reason: "r2 holds." },
      ],
    });
  });

  it("fails without pushing when the manifest names a branch outside the task's own", async () => {
    bootSplitSandbox((branch) => {
      const manifest = constructManifest(branch);

      manifest.pullRequests[1]!.branch = "main";

      return manifest;
    });

    await expect(implementChange({ maxPullRequests: 2 })).rejects.toThrow(
      /feature's branch isn't agentjam\/\w+-<id>/,
    );

    expect(sandbox.pushBranch).not.toHaveBeenCalled();
    expect(sandbox.push).not.toHaveBeenCalled();
    expect(GitHubServices.createPullRequest).not.toHaveBeenCalled();
  });

  it("fails without pushing when the manifest lists more pull requests than the task may open", async () => {
    bootSplitSandbox((branch) => {
      const manifest = constructManifest(branch);

      manifest.pullRequests.push({
        ...manifest.pullRequests[1]!,
        id: "docs",
        branch: `${branch}-docs`,
        base: "feature",
        rows: [],
      });

      return manifest;
    });

    await expect(implementChange({ maxPullRequests: 2 })).rejects.toThrow(
      "it lists 3 pull requests, more than the 2 the task may open",
    );

    expect(sandbox.pushBranch).not.toHaveBeenCalled();
    expect(GitHubServices.createPullRequest).not.toHaveBeenCalled();
  });

  it("opens one pull request as before when pi wrote no manifest", async () => {
    bootSplitSandbox(() => undefined);

    const { artifacts } = await implementChange({ maxPullRequests: 3 });

    expect(sandbox.push).toHaveBeenCalledTimes(1);
    expect(sandbox.pushBranch).not.toHaveBeenCalled();
    expect(sandbox.switchBranch).not.toHaveBeenCalled();

    expect(openedPullRequests()).toEqual([
      expect.objectContaining({ head: taskBranch, title: "Trim coupon codes" }),
    ]);

    expect(artifacts.map(({ name }) => name)).not.toContain(
      "pull-requests.json",
    );
  });

  it("never reads a manifest with the default of 1", async () => {
    const { artifacts } = await implementChange({});

    expect(sandbox.readTextFile).not.toHaveBeenCalledWith(
      PULL_REQUESTS_FILE_PATH,
    );

    expect(sandbox.push).toHaveBeenCalledTimes(1);
    expect(sandbox.pushBranch).not.toHaveBeenCalled();

    expect(openedPullRequests()).toEqual([
      {
        title: "Trim coupon codes",
        body: "One pull request.",
        head: taskBranch,
        base: "main",
        draft: false,
      },
    ]);

    expect(JSON.parse(textArtifact(artifacts, "pull-request.json"))).toEqual({
      repository: "acme/widgets",
      number: 12,
      url: pullRequestUrl(12),
      branch: taskBranch,
    });

    expect(artifacts.map(({ name }) => name)).not.toContain(
      "pull-requests.json",
    );
  });

  it("resumes a partial publish without pushing or opening again what was done", async () => {
    bootSplitSandbox(constructManifest, (booted) => {
      booted.pushBranch.mockImplementation(async (_token, head) => {
        if (booted.pushBranch.mock.calls.length === 2) {
          throw new SandboxUnreachableError("The sandbox could not be reached");
        }

        return heads.get(head) ?? "head123";
      });

      vi.mocked(CodingSandbox.reconnect).mockResolvedValue(
        booted as unknown as CodingSandbox,
      );
    });

    await implementChange({ maxPullRequests: 2 });

    expect(CodingSandbox.reconnect).toHaveBeenCalledTimes(1);
    expect(sandbox.code).toHaveBeenCalledTimes(1);

    expect(
      (
        vi.mocked(CodingSandbox.reconnect).mock.calls[0]![0] as {
          pullRequests?: SplitPullRequest[];
        }
      ).pullRequests,
    ).toEqual([
      {
        id: "refactor",
        branch: `${taskBranch}-refactor`,
        pushedSha: "aaaa1111aaaa",
        number: 12,
        url: pullRequestUrl(12),
      },
    ]);

    expect(pushedBranches()).toEqual([
      [`${taskBranch}-refactor`, undefined],
      [`${taskBranch}-feature`, undefined],
      [`${taskBranch}-feature`, undefined],
    ]);

    expect(openedPullRequests().map(({ head }) => head)).toEqual([
      `${taskBranch}-refactor`,
      `${taskBranch}-feature`,
    ]);
  });

  it("fixes CI on the lowest failing pull request and pushes the branches restacked above it", async () => {
    bootSplitSandbox(constructManifest, (booted) => {
      booted.code.mockImplementation(async ({ prompt }: CodingRunOptions) => {
        if (prompt.includes("Split pull requests")) {
          heads.set(`${taskBranch}-refactor`, "cccc3333cccc");
          heads.set(`${taskBranch}-feature`, "dddd4444dddd");
        }

        return {
          summary: "Done.",
          failure: undefined,
          commitCount: 1,
          question: undefined,
          gate: undefined,
        };
      });
    });

    vi.spyOn(GitHubServices, "waitForCi").mockImplementation(
      async (_token, _repository, sha) =>
        sha === "aaaa1111aaaa"
          ? {
              status: "failed",
              failures: [
                {
                  workflow: "Tests",
                  job: "unit",
                  steps: ["Test"],
                  url: "https://github.com/acme/widgets/actions/runs/1/job/1",
                  log: "error",
                },
              ],
            }
          : { status: "passed" },
    );

    const { artifacts } = await implementChange({
      maxPullRequests: 2,
      monitorCi: true,
    });

    expect(
      vi.mocked(GitHubServices.waitForCi).mock.calls.map(([, , sha]) => sha),
    ).toEqual(["aaaa1111aaaa", "cccc3333cccc", "dddd4444dddd"]);

    expect(sandbox.switchBranch.mock.calls.at(-1)).toEqual([
      `${taskBranch}-refactor`,
      "main",
    ]);

    const fixPrompt = sandbox.code.mock.calls.at(-1)![0].prompt;

    expect(fixPrompt).toContain(
      `The failure is in pull request #12, whose branch ${taskBranch}-refactor is checked out.`,
    );

    expect(fixPrompt).toContain(
      `Then rebase the branches stacked on it, in order: ${taskBranch}-feature,`,
    );

    expect(pushedBranches().slice(2)).toEqual([
      [`${taskBranch}-refactor`, "aaaa1111aaaa"],
      [`${taskBranch}-feature`, "bbbb2222bbbb"],
    ]);

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "CI passed on every pull request.",
    );
  });

  it("opens a new pull request on a follow-up that names none of them", async () => {
    const { task } = await implementChange({ maxPullRequests: 2 });

    bootSplitSandbox(() => undefined);

    await implementChange({}, task.id);

    expect(GitHubServices.findOpenPullRequest).not.toHaveBeenCalled();
    expect(openedPullRequests()).toHaveLength(3);
    expect(sandbox.push).toHaveBeenCalledTimes(1);
  });
});
