import {
  attachment,
  create,
  MemoryRelay,
  type Agent,
  type JsonObject,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
  OPEN_PULL_REQUEST_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import {
  implementChangeInputSchema,
  implementChange as implementChangeSkill,
} from "../src/agent/skills/implementChange.js";
import { mediaLine, pullRequestBody } from "../src/agent/utils.js";
import { ConversationCommands } from "../src/conversations/commands.js";
import { GitHubServices } from "../src/github/services.js";
import {
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
} from "../src/pi/constants.js";
import { sessionId } from "../src/pi/utils.js";
import { ReviewWatchCommands } from "../src/reviews/commands.js";
import { REVIEW_FEEDBACK_TRIGGER_NAME } from "../src/reviews/constants.js";
import { ReviewWatchServices } from "../src/reviews/services.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import {
  ATTACHMENTS_DIRECTORY,
  CHECKS_FILE_PATH,
  CI_DIRECTORY,
  CI_FAILURES_FILE_PATH,
  LEDGER_FILE_PATH,
  MAX_SCREENSHOT_BYTES,
  PNG_SIGNATURE,
  PROVE_FILE_PATH,
  RECORDINGS_DIRECTORY,
  REQUEST_FILE_PATH,
  SCAN_FILE_PATH,
  WEBM_SIGNATURE,
} from "../src/task/constants.js";
import type { Media } from "../src/task/types.js";
import { fakeSandbox, REPOSITORY, textArtifact, USER } from "./fakes.js";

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

vi.mock("../src/checkpoints/commands.js");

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

const PULL_REQUEST_URL = "https://github.com/acme/widgets/pull/12";

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;

const implementChange = async (input: JsonObject) => {
  const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    subscribe: false,
    input,
  });

  return task.result();
};

const openedBranch = async (skill = IMPLEMENT_CHANGE_SKILL_NAME) => {
  const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
    skill,
    subscribe: false,
    input: { repository: "acme/widgets" },
  });

  const { branch } = JSON.parse(
    textArtifact(await task.result(), "pull-request.json"),
  ) as { branch: string };

  return { task, branch };
};

const followUp = async (follows: string, input: JsonObject) => {
  const task = await requester.propose(AGENT_NAME, "Keep codes padded", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    follows,
    subscribe: false,
    input,
  });

  return { task, artifacts: await task.result() };
};

const acceptsContinueFrom = (continueFrom: string) =>
  implementChangeInputSchema.safeParse({
    repository: "acme/widgets",
    continueFrom,
  }).success;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);

  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    fakeSandbox(
      {
        [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
        [PULL_REQUEST_BODY_FILE_PATH]:
          "Trims coupon codes before applying them.",
      },
      { commitCount: 1 },
    ) as unknown as CodingSandbox,
  );

  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "createPullRequest").mockResolvedValue({
    number: 12,
    url: PULL_REQUEST_URL,
  });

  vi.spyOn(GitHubServices, "addLabels").mockResolvedValue();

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

describe("Implement Change", () => {
  it("opens a labeled draft that closes the linked issue", async () => {
    const artifacts = await implementChange({
      repository: "acme/widgets",
      draft: true,
      labels: ["agentjam", "bug"],
      linkIssue: {
        url: "https://github.com/acme/widgets/issues/3",
        closes: true,
      },
    });

    expect(GitHubServices.createPullRequest).toHaveBeenCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      expect.objectContaining({
        title: "Trim coupon codes",
        body: "Trims coupon codes before applying them.\n\nCloses acme/widgets#3",
        base: "main",
        draft: true,
      }),
    );

    expect(GitHubServices.addLabels).toHaveBeenCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      12,
      ["agentjam", "bug"],
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      `Opened the draft ${PULL_REQUEST_URL}`,
    );
  });

  it("reports labels it couldn't add without failing", async () => {
    vi.mocked(GitHubServices.addLabels).mockRejectedValue(
      new Error("Resource not accessible by integration"),
    );

    const artifacts = await implementChange({
      repository: "acme/widgets",
      labels: ["bug"],
    });

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "The labels couldn't be added: Resource not accessible by integration",
    );
  });

  it("opens a ready pull request without labels by default", async () => {
    await implementChange({ repository: "acme/widgets" });

    expect(GitHubServices.createPullRequest).toHaveBeenCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      expect.objectContaining({ draft: false }),
    );

    expect(GitHubServices.addLabels).not.toHaveBeenCalled();
  });

  it("puts pi's summary under its own heading after the pull request's link", async () => {
    const artifacts = await implementChange({ repository: "acme/widgets" });

    expect(textArtifact(artifacts, "pull-request.md")).toMatch(
      new RegExp(
        `^Opened ${PULL_REQUEST_URL}\\n\\n## Summary\\n\\nDone\\.\\n\\n## Verification\\n\\n[\\s\\S]*$`,
      ),
    );
  });

  it("reports what the recorded checks verified, what none did, and the problems left as they are", async () => {
    const sandbox = fakeSandbox(
      {
        [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
        [CHECKS_FILE_PATH]: {
          unchecked: ["docs/coupons.md"],
          results: [
            {
              project: ".",
              kind: "test",
              command: "pnpm test",
              exitCode: 0,
              timedOut: false,
            },
            {
              project: "web",
              kind: "lint",
              command: "pnpm lint",
              exitCode: 2,
              timedOut: false,
            },
            {
              project: "web",
              kind: "build",
              command: "pnpm build",
              exitCode: 124,
              timedOut: true,
            },
          ],
          passed: false,
        },
        [PROVE_FILE_PATH]: {
          command: "pnpm test coupons",
          withFix: { exitCode: 0 },
          withoutFix: { exitCode: 0, timedOut: false },
          proved: false,
        },
        [SCAN_FILE_PATH]: {
          tools: { gitleaks: "ran", semgrep: "missing" },
          findings: [
            {
              tool: "gitleaks",
              rule: "generic-api-key",
              file: "src/coupons.ts",
              line: 4,
              endLine: 4,
              message: "A secret",
            },
          ],
          clean: false,
        },
      },
      { commitCount: 1, summary: "Trimmed coupon codes." },
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const report = textArtifact(
      await implementChange({ repository: "acme/widgets" }),
      "pull-request.md",
    );

    const section = report.slice(report.indexOf("## Verification"));

    expect(section).toContain(
      "**Verified**\n\n- `pnpm test` passed in `.` (test).",
    );

    expect(section).toContain(
      "**Not verified**\n\n- No detected project holds these changed files, so no check covers them: `docs/coupons.md`.\n" +
        "- The changed lines weren't scanned for unsafe code: semgrep isn't installed.",
    );

    expect(section).toContain(
      "**Problems left as they are**\n\n- `pnpm lint` failed with exit code 2 in `web` (lint).\n" +
        "- `pnpm build` timed out in `web` (build).\n" +
        "- `pnpm test coupons` still passes without the change, so its tests don't cover what the change does.\n" +
        "- gitleaks `generic-api-key` at `src/coupons.ts:4`: A secret",
    );

    expect(section).not.toContain("found nothing");
    expect(section).not.toContain("No test was shown");
  });

  it("tells the requester what no record covers without naming the sandbox's tools", async () => {
    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      fakeSandbox(
        { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
        { commitCount: 1, summary: "Trimmed coupon codes." },
      ) as unknown as CodingSandbox,
    );

    const report = textArtifact(
      await implementChange({ repository: "acme/widgets" }),
      "pull-request.md",
    );

    const section = report.slice(report.indexOf("## Verification"));

    expect(section).toContain(
      "**Not verified**\n\n- The repository's checks weren't run on the change.\n" +
        "- No test was shown to fail without the change.\n",
    );

    expect(section).not.toContain("dev ");
  });

  it("says a clean, proved change is verified, and lists nothing as a problem", async () => {
    const sandbox = fakeSandbox(
      {
        [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
        [CHECKS_FILE_PATH]: {
          unchecked: [],
          results: [
            { project: ".", kind: "test", command: "pnpm test", exitCode: 0 },
          ],
          passed: true,
        },
        [PROVE_FILE_PATH]: {
          command: "pnpm test coupons",
          withFix: { exitCode: 0 },
          withoutFix: { exitCode: 1 },
          proved: true,
        },
        [SCAN_FILE_PATH]: {
          tools: { gitleaks: "ran", semgrep: "ran" },
          findings: [],
          clean: true,
        },
      },
      { commitCount: 1, summary: "Trimmed coupon codes." },
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const report = textArtifact(
      await implementChange({ repository: "acme/widgets" }),
      "pull-request.md",
    );

    expect(report).toContain(
      "## Verification\n\n**Verified**\n\n- `pnpm test` passed in `.` (test).\n" +
        "- The tests `pnpm test coupons` runs pass with the change and fail without it.\n" +
        "- gitleaks and semgrep found nothing on the changed lines.",
    );
  });

  it("delivers the screenshots the change left as images, and says which page has no before shot", async () => {
    const png = new Uint8Array([...PNG_SIGNATURE, 7, 7]);

    const sandbox = fakeSandbox(
      { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
      { commitCount: 1 },
    );

    sandbox.listFiles.mockResolvedValue([
      { name: "checkout-before.png", bytes: png.length },
      { name: "checkout-after.png", bytes: png.length },
      { name: "cart-after.png", bytes: png.length },
      { name: "huge.png", bytes: MAX_SCREENSHOT_BYTES + 1 },
      { name: "notes.txt", bytes: 3 },
    ]);

    sandbox.readBytes.mockResolvedValue(png);

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const artifacts = await implementChange({ repository: "acme/widgets" });
    const report = textArtifact(artifacts, "pull-request.md");
    const images = artifacts.filter((artifact) => artifact.type === "file");

    expect(report).toContain(
      "## Screenshots\n\n**Delivered with this report**\n\n" +
        "- `cart-after.png`: the page with the change. No before screenshot came with it, so nothing here shows how the page looked without the change.\n" +
        "- `checkout-before.png` and `checkout-after.png`: the page before the change, and with it.\n\n" +
        "**Not delivered**\n\n- `huge.png`: it is larger than 4 MiB.\n" +
        "- 1 other file in the screenshots directory, not named as `dev shot` names a screenshot.",
    );

    expect(images.map(({ name, mimeType }) => [name, mimeType])).toEqual([
      ["cart-after.png", "image/png"],
      ["checkout-after.png", "image/png"],
      ["checkout-before.png", "image/png"],
    ]);

    expect(
      new Uint8Array(await new Response(images[0]!.stream()).arrayBuffer()),
    ).toEqual(png);
  });

  it("delivers the recording and outputs the change left before opening a pull request that mentions the recording", async () => {
    const webm = new Uint8Array([...WEBM_SIGNATURE, 9, 9]);

    const sandbox = fakeSandbox(
      {
        [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
        [PULL_REQUEST_BODY_FILE_PATH]: "Trims coupon codes.",
      },
      { commitCount: 1 },
    );

    sandbox.listFiles.mockImplementation(async (directory) =>
      directory === RECORDINGS_DIRECTORY
        ? [{ name: "checkout-demo.webm", bytes: webm.length }]
        : [],
    );

    sandbox.readStream.mockImplementation(() =>
      (async function* () {
        yield webm;
      })(),
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const artifacts = await implementChange({ repository: "acme/widgets" });
    const [opened] = vi.mocked(GitHubServices.createPullRequest).mock.calls;

    expect(sandbox.deliverOutputs).toHaveBeenCalledOnce();

    expect(sandbox.deliverOutputs.mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(GitHubServices.createPullRequest).mock.invocationCallOrder[0]!,
    );

    expect(opened![2].body).toBe(
      "Trims coupon codes.\n\n" +
        "A recording of this change was delivered with the AgentJam task that opened this pull request.",
    );

    expect(
      artifacts
        .filter((artifact) => artifact.type === "file")
        .map(({ name, key }) => [name, key]),
    ).toEqual([["checkout-demo.webm", "recording-checkout-demo"]]);

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "## Recordings\n\n**Delivered with this report**\n\n- `checkout-demo.webm`",
    );
  });

  it("says nothing about screenshots when the change left none", async () => {
    const artifacts = await implementChange({ repository: "acme/widgets" });

    expect(textArtifact(artifacts, "pull-request.md")).not.toContain(
      "## Screenshots",
    );

    expect(artifacts.filter((artifact) => artifact.type === "file")).toEqual(
      [],
    );
  });

  it("records which task's conversation opened a pull request, and not one that only pushed to it", async () => {
    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets" },
    });

    await task.result();

    expect(ConversationCommands.record).toHaveBeenCalledExactlyOnceWith({
      principal: "guest:alice",
      repositoryId: REPOSITORY.id,
      pullRequest: 12,
      sessionId: sessionId(task.id),
      branch: expect.stringMatching(/^agentjam\//),
      purpose: "change",
    });

    vi.mocked(ConversationCommands.record).mockClear();

    vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      headBranch: "feature",
      baseBranch: "main",
    });

    await implementChange({ repository: "acme/widgets", pullRequest: 7 });

    expect(ConversationCommands.record).not.toHaveBeenCalled();
  });

  it("delivers the pull request's details, without telling a one-off's requester to schedule a watch", async () => {
    const artifacts = await implementChange({ repository: "acme/widgets" });

    expect(JSON.parse(textArtifact(artifacts, "pull-request.json"))).toEqual({
      repository: "acme/widgets",
      number: 12,
      url: PULL_REQUEST_URL,
      branch: expect.stringMatching(/^agentjam\//),
    });

    expect(textArtifact(artifacts, "pull-request.md")).not.toContain(
      "schedule_task",
    );
  });

  it("subscribes the requester to the pull request's reviews for 14 days, on the task's model", async () => {
    const watch = vi.spyOn(ReviewWatchServices, "watch").mockResolvedValue({});

    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      input: {
        repository: "acme/widgets",
        model: "claude-opus-5-5",
        thinkingLevel: "high",
      },
    });

    const subscription = await task.getSubscription();

    expect(subscription).toMatchObject({
      skill: MONITOR_REVIEWS_SKILL_NAME,
      trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
    });

    expect(subscription!.expiresAt.getTime() - Date.now()).toBeGreaterThan(
      13 * 24 * 60 * 60 * 1000,
    );

    expect(ReviewWatchCommands.isWatching).toHaveBeenCalledWith(
      "alice",
      expect.objectContaining({
        repository: "acme/widgets",
        repositoryId: REPOSITORY.id,
        number: 12,
      }),
    );

    await vi.waitFor(() =>
      expect(watch).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            repository: "acme/widgets",
            pullRequest: 12,
            model: "claude-opus-5-5",
            thinkingLevel: "high",
            monitorCi: false,
          }),
        }),
        expect.anything(),
      ),
    );
  });

  it("starts no second subscription to a pull request the requester already watches", async () => {
    vi.mocked(ReviewWatchCommands.isWatching).mockResolvedValue(true);

    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      input: { repository: "acme/widgets" },
    });

    expect(await task.getSubscription()).toBeUndefined();

    expect(textArtifact(await task.result(), "pull-request.md")).not.toContain(
      "schedule_task",
    );
  });

  it("falls back to pi's summary when it wrote no description", async () => {
    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      fakeSandbox(
        { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
        { commitCount: 1, summary: "Trimmed coupon codes." },
      ) as unknown as CodingSandbox,
    );

    await implementChange({ repository: "acme/widgets" });

    expect(GitHubServices.createPullRequest).toHaveBeenCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      expect.objectContaining({ body: "Trimmed coupon codes." }),
    );
  });

  it("keeps pi's session under the task's id", async () => {
    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets" },
    });

    await task.result();

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: task.id, forkFrom: undefined },
      }),
    );
  });

  it("continues an investigation's conversation when the sandbox still holds it", async () => {
    const sandbox = fakeSandbox(
      { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
      { commitCount: 1, summary: "Trimmed coupon codes." },
    );

    sandbox.continuesEarlierSession.mockResolvedValue(true);

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets", continueFrom: "task_9" },
    });

    const artifacts = await task.result();

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({ session: { id: task.id, forkFrom: "task-9" } }),
    );

    expect(sandbox.code.mock.calls[0]![0].prompt).toContain(
      "<New task in this conversation>",
    );

    expect(sandbox.code.mock.calls[0]![0].prompt).toContain(REQUEST_FILE_PATH);

    expect(textArtifact(artifacts, "pull-request.md")).not.toContain(
      "earlier conversation",
    );
  });

  it("starts from the request alone, and says so in its report, when that conversation is gone", async () => {
    const sandbox = fakeSandbox(
      { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
      { commitCount: 1, summary: "Trimmed coupon codes." },
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const artifacts = await implementChange({
      repository: "acme/widgets",
      continueFrom: "task_9",
    });

    const report = textArtifact(artifacts, "pull-request.md");

    expect(sandbox.code.mock.calls[0]![0].prompt).not.toContain(
      "<New task in this conversation>",
    );

    expect(sandbox.push).toHaveBeenCalled();
    expect(report).toContain(PULL_REQUEST_URL);
    expect(report).toContain("## Started without the earlier conversation");

    expect(report).toContain(
      "The conversation of task task_9 was no longer kept for this repository",
    );

    expect(report.indexOf("## Summary")).toBeLessThan(
      report.indexOf("## Started without"),
    );
  });

  it("says a cold start in the report of a run that changed nothing, too", async () => {
    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      fakeSandbox() as unknown as CodingSandbox,
    );

    const artifacts = await implementChange({
      repository: "acme/widgets",
      continueFrom: "task_9",
    });

    expect(textArtifact(artifacts, "pull-request.md")).toMatch(
      /^No changes were made\.[\s\S]*## Started without the earlier conversation/,
    );
  });

  it("says nothing about earlier conversations when the task names none", async () => {
    const artifacts = await implementChange({ repository: "acme/widgets" });

    expect(textArtifact(artifacts, "pull-request.md")).not.toContain(
      "earlier conversation",
    );
  });

  it("lets a new branch be rewritten", async () => {
    await implementChange({ repository: "acme/widgets" });

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: expect.stringMatching(/^agentjam\//),
        rewritable: true,
      }),
    );
  });

  it.each([
    { headBranch: "agentjam/1234abcd", rewritable: true },
    { headBranch: "feature", rewritable: false },
  ])(
    "only lets an existing pull request's $headBranch be rewritten when it's the agent's",
    async ({ headBranch, rewritable }) => {
      vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
        number: 7,
        url: "https://github.com/acme/widgets/pull/7",
        headBranch,
        baseBranch: "main",
      });

      const artifacts = await implementChange({
        repository: "acme/widgets",
        pullRequest: 7,
      });

      expect(CodingSandbox.boot).toHaveBeenCalledWith(
        expect.objectContaining({ branch: headBranch, rewritable }),
      );

      expect(textArtifact(artifacts, "pull-request.md")).toContain(
        "Updated https://github.com/acme/widgets/pull/7",
      );
    },
  );
});

describe("Implement Change follow-ups", () => {
  it("pushes to the earlier task's pull request in that task's conversation", async () => {
    const opened = await openedBranch();

    vi.spyOn(GitHubServices, "findOpenPullRequest").mockResolvedValue({
      number: 12,
      url: PULL_REQUEST_URL,
    });

    vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
      number: 12,
      url: PULL_REQUEST_URL,
      headBranch: opened.branch,
      baseBranch: "main",
    });

    const sandbox = fakeSandbox({}, { commitCount: 1 });

    sandbox.continuesEarlierSession.mockResolvedValue(true);

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const { task, artifacts } = await followUp(opened.task.id, {
      repository: "acme/widgets",
    });

    const report = textArtifact(artifacts, "pull-request.md");
    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(GitHubServices.findOpenPullRequest).toHaveBeenCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      opened.branch,
    );

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({
        branch: opened.branch,
        rewritable: true,
        session: {
          id: sessionId(task.id),
          forkFrom: sessionId(opened.task.id),
        },
      }),
    );

    expect(GitHubServices.createPullRequest).toHaveBeenCalledOnce();
    expect(report).toContain(`Updated ${PULL_REQUEST_URL}`);
    expect(report).not.toContain("earlier conversation");
    expect(prompt).toContain("<New task in this conversation>");
    expect(prompt).toContain("re-check only the files this task touches");
  });

  it.each([
    { choice: "baseBranch", input: { baseBranch: "release" } },
    { choice: "draft", input: { draft: true } },
  ])(
    "opens a new pull request when the follow-up sets $choice",
    async ({ input }) => {
      const opened = await openedBranch();

      vi.spyOn(GitHubServices, "findOpenPullRequest");

      await followUp(opened.task.id, { repository: "acme/widgets", ...input });

      expect(GitHubServices.findOpenPullRequest).not.toHaveBeenCalled();
      expect(GitHubServices.createPullRequest).toHaveBeenCalledTimes(2);
    },
  );

  it("pushes to the pull request the follow-up names rather than the earlier one", async () => {
    const opened = await openedBranch();

    vi.spyOn(GitHubServices, "findOpenPullRequest");

    vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      headBranch: "agentjam/77777777",
      baseBranch: "main",
    });

    const { artifacts } = await followUp(opened.task.id, {
      repository: "acme/widgets",
      pullRequest: 7,
    });

    expect(GitHubServices.findOpenPullRequest).not.toHaveBeenCalled();

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "Updated https://github.com/acme/widgets/pull/7",
    );
  });

  it("opens a new pull request once the earlier one is closed, and says the earlier conversation was gone", async () => {
    const opened = await openedBranch();

    vi.spyOn(GitHubServices, "findOpenPullRequest").mockResolvedValue(
      undefined,
    );

    const { task, artifacts } = await followUp(opened.task.id, {
      repository: "acme/widgets",
    });

    const report = textArtifact(artifacts, "pull-request.md");

    expect(GitHubServices.createPullRequest).toHaveBeenCalledTimes(2);

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({ branch: `agentjam/${task.id.slice(0, 8)}` }),
    );

    expect(report).toContain(
      `The conversation of task ${opened.task.id} was no longer kept for this repository`,
    );
  });

  it("keeps working on the pull request the earlier task was given, since a follow-up inherits its input", async () => {
    vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      headBranch: "feature",
      baseBranch: "main",
    });

    const pushed = await requester.propose(AGENT_NAME, "Fix the conflicts", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets", pullRequest: 7 },
    });

    await pushed.result();

    vi.spyOn(GitHubServices, "findOpenPullRequest");

    await followUp(pushed.id, { repository: "acme/widgets" });

    expect(GitHubServices.findOpenPullRequest).not.toHaveBeenCalled();
    expect(GitHubServices.createPullRequest).not.toHaveBeenCalled();

    expect(GitHubServices.getPullRequest).toHaveBeenLastCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      7,
    );

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({ branch: "feature" }),
    );
  });

  it("thinks at the earlier task's level when the follow-up leaves the level out", async () => {
    vi.spyOn(GitHubServices, "findOpenPullRequest").mockResolvedValue(
      undefined,
    );

    const opened = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets", thinkingLevel: "high" },
    });

    await opened.result();
    await followUp(opened.id, { repository: "acme/widgets" });

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({ thinkingLevel: "high" }),
    );
  });
});

describe("A follow-up of a task run under Open Pull Request, Implement Change's old name", () => {
  it("pushes to the pull request that task opened", async () => {
    const preRename = {
      ...implementChangeSkill,
      name: OPEN_PULL_REQUEST_SKILL_NAME,
    };

    const skills = [...AgentServices.skills, preRename];

    await Promise.all([requester.close(), coder.close()]);
    network = new MemoryRelay();

    const handle = await create({
      name: AGENT_NAME,
      network,
      ...AgentServices.profile(),
      skills,
    });

    coder = await handle.connect({ skills });
    requester = await (await create({ name: "alice", network })).connect();

    const opened = await openedBranch(OPEN_PULL_REQUEST_SKILL_NAME);

    vi.spyOn(GitHubServices, "findOpenPullRequest").mockResolvedValue({
      number: 12,
      url: PULL_REQUEST_URL,
    });

    vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
      number: 12,
      url: PULL_REQUEST_URL,
      headBranch: opened.branch,
      baseBranch: "main",
    });

    const { artifacts } = await followUp(opened.task.id, {
      repository: "acme/widgets",
    });

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({ branch: opened.branch }),
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      `Updated ${PULL_REQUEST_URL}`,
    );
  });
});

describe("Implement Change's task directory", () => {
  it("writes the request and every attachment into the sandbox, and points pi at them", async () => {
    const sandbox = fakeSandbox(
      { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
      { commitCount: 1 },
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets" },
      attachments: [
        attachment("TypeError: reading 'trim'", { name: "trace.txt" }),
        attachment(
          JSON.stringify({ rows: [{ id: "r1", text: "Codes are trimmed" }] }),
          {
            name: "ledger.json",
          },
        ),
      ],
    });

    await task.result();

    const paths = sandbox.writeFiles.mock.calls.flatMap(([files]) =>
      files.map(({ path }) => path),
    );

    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(paths.slice(0, 4)).toEqual([
      REQUEST_FILE_PATH,
      LEDGER_FILE_PATH,
      `${ATTACHMENTS_DIRECTORY}/trace.txt`,
      `${ATTACHMENTS_DIRECTORY}/ledger.json`,
    ]);

    expect(sandbox.checkout.mock.invocationCallOrder[0]).toBeLessThan(
      sandbox.writeFiles.mock.invocationCallOrder[0]!,
    );

    expect(prompt).toContain(`Your task is in ${REQUEST_FILE_PATH}`);
    expect(prompt).toContain("trace.txt, ledger.json");
    expect(prompt).toContain(`${LEDGER_FILE_PATH} holds the 1 acceptance row`);
    expect(prompt).not.toContain("Trim coupon codes");
  });

  it("tells pi which files sent with the task couldn't be copied in, and why", async () => {
    const sandbox = fakeSandbox(
      { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
      { commitCount: 1 },
    );

    sandbox.upload.mockResolvedValueOnce({
      taken: [],
      skipped: [{ name: "recording.mov", problem: "It is too large." }],
    });

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets" },
      attachments: [attachment("movie", { name: "recording.mov" })],
    });

    await task.result();

    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(prompt).toContain("<Files left out>");
    expect(prompt).toContain("- recording.mov wasn't taken. It is too large.");
  });

  it("fails before starting a sandbox when the attached ledger isn't one", async () => {
    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets" },
      attachments: [attachment("{}", { name: "ledger.json" })],
    });

    await expect(task.result()).rejects.toThrow(
      /ledger\.json attachment isn't a ledger/,
    );

    expect(CodingSandbox.boot).not.toHaveBeenCalled();
  });

  it("writes every failed job's whole log before asking pi for a CI fix", async () => {
    const sandbox = fakeSandbox(
      { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
      { commitCount: 1 },
    );

    const failure = {
      workflow: "CI",
      job: "test",
      steps: ["Run tests"],
      url: `${PULL_REQUEST_URL}/checks`,
      log: "FAIL src/coupons.test.ts",
    };

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    vi.spyOn(GitHubServices, "waitForCi")
      .mockResolvedValueOnce({ status: "failed", failures: [failure] })
      .mockResolvedValueOnce({ status: "passed" });

    const artifacts = await implementChange({
      repository: "acme/widgets",
      monitorCi: true,
    });

    const [directory, files] = sandbox.replaceDirectory.mock.calls[0]!;

    expect(directory).toBe(CI_DIRECTORY);

    expect(files).toContainEqual({
      path: `${CI_DIRECTORY}/test.log`,
      data: failure.log,
    });

    expect(sandbox.replaceDirectory.mock.invocationCallOrder[0]).toBeLessThan(
      sandbox.code.mock.invocationCallOrder[1]!,
    );

    expect(sandbox.code.mock.calls[1]![0].prompt).toContain(
      CI_FAILURES_FILE_PATH,
    );

    expect(sandbox.code.mock.calls[1]![0].prompt).not.toContain(failure.log);
    expect(textArtifact(artifacts, "pull-request.md")).toContain("CI passed.");
  });
});

const mediaOf = (shots: number, recordings: number): Media => ({
  shots: {
    taken: Array.from({ length: shots }, (_, index) => ({
      name: `page-${index}.png`,
      bytes: new Uint8Array(),
    })),
    skipped: [],
    otherFiles: 0,
  },
  recordings: {
    taken: Array.from({ length: recordings }, (_, index) => ({
      name: `page-${index}.webm`,
      stream: (async function* () {})(),
    })),
    skipped: [],
    otherFiles: 0,
  },
});

describe("pullRequestBody", () => {
  it("mentions an issue outside GitHub by its link", () => {
    expect(
      pullRequestBody(
        "Fixes the crash.",
        undefined,
        {
          url: "https://acme.atlassian.net/browse/SHOP-12",
          closes: false,
        },
        mediaOf(0, 0),
      ),
    ).toBe(
      "Fixes the crash.\n\nRelated to https://acme.atlassian.net/browse/SHOP-12",
    );
  });

  it("names the pull request a stacked one builds on", () => {
    const stackedOn = {
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      headBranch: "feature",
      baseBranch: "main",
    };

    expect(
      pullRequestBody("Adds tests.", stackedOn, undefined, mediaOf(0, 0)),
    ).toBe("Stacked on #7.\n\nAdds tests.");
  });

  it("says what was delivered with the task that opened it, before the issue it closes", () => {
    expect(
      pullRequestBody(
        "Fixes the crash.",
        undefined,
        { url: "https://github.com/acme/widgets/issues/3", closes: true },
        mediaOf(2, 1),
      ),
    ).toBe(
      "Fixes the crash.\n\n" +
        "Screenshots and a recording of this change were delivered with the AgentJam task that opened this pull request.\n\n" +
        "Closes acme/widgets#3",
    );
  });
});

describe("mediaLine", () => {
  it.each([
    [1, 0, "A screenshot of this change was delivered"],
    [3, 0, "Screenshots of this change were delivered"],
    [0, 1, "A recording of this change was delivered"],
    [0, 2, "Recordings of this change were delivered"],
    [1, 1, "A screenshot and a recording of this change were delivered"],
    [2, 2, "Screenshots and recordings of this change were delivered"],
  ])(
    "names %i screenshots and %i recordings as they were delivered",
    (shots, recordings, opening) => {
      expect(mediaLine(mediaOf(shots, recordings))).toBe(
        `${opening} with the AgentJam task that opened this pull request.`,
      );
    },
  );

  it("is left out when nothing was delivered", () => {
    expect(mediaLine(mediaOf(0, 0))).toBeUndefined();
  });
});

describe("implementChangeInputSchema", () => {
  it("rejects a draft or linked issue for an existing pull request", () => {
    expect(
      implementChangeInputSchema.safeParse({
        repository: "acme/widgets",
        pullRequest: 7,
        draft: true,
      }).success,
    ).toBe(false);

    expect(
      implementChangeInputSchema.safeParse({
        repository: "acme/widgets",
        pullRequest: 7,
        linkIssue: {
          url: "https://github.com/acme/widgets/issues/3",
          closes: true,
        },
      }).success,
    ).toBe(false);
  });

  it("only takes a task's id to continue from", () => {
    expect(acceptsContinueFrom("3f2a9c1e-7b64-4d0a-9a51-0c2e8b7d6f10")).toBe(
      true,
    );

    expect(acceptsContinueFrom("task 9")).toBe(false);
    expect(acceptsContinueFrom("../sessions/*")).toBe(false);
    expect(acceptsContinueFrom("`rm -rf`")).toBe(false);
    expect(acceptsContinueFrom("")).toBe(false);
  });

  it("accepts labels for an existing pull request", () => {
    expect(
      implementChangeInputSchema.safeParse({
        repository: "acme/widgets",
        pullRequest: 7,
        labels: ["bug"],
      }).success,
    ).toBe(true);
  });

  it("rejects a linked issue that isn't a web link", () => {
    expect(
      implementChangeInputSchema.safeParse({
        repository: "acme/widgets",
        linkIssue: { url: "javascript:alert(1)", closes: false },
      }).success,
    ).toBe(false);
  });
});
