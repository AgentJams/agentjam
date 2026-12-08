import {
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type JsonObject,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  MAINTAIN_REPOSITORY_SKILL_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { maintainRepositoryInputSchema } from "../src/agent/skills/maintainRepository.js";
import { ConversationCommands } from "../src/conversations/commands.js";
import { GitHubServices } from "../src/github/services.js";
import {
  DEFAULT_MODEL,
  PULL_REQUEST_FILE_PATH,
  SUPPORTED_MODELS,
} from "../src/pi/constants.js";
import { sessionId } from "../src/pi/utils.js";
import { ReviewWatchCommands } from "../src/reviews/commands.js";
import { REVIEW_FEEDBACK_TRIGGER_NAME } from "../src/reviews/constants.js";
import { ReviewWatchServices } from "../src/reviews/services.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import { REQUEST_FILE_PATH } from "../src/task/constants.js";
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

const REF = { owner: "acme", name: "widgets" };

const PULL_REQUEST_URL = "https://github.com/acme/widgets/pull/12";

const RECORDED = {
  principal: "guest:alice",
  repositoryId: REPOSITORY.id,
  pullRequest: 9,
  sessionId: "earlier-session",
  branch: "agentjam/earlier1",
  purpose: "maintenance",
};

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;
let sandbox: FakeSandbox;

const maintain = (input: JsonObject, text = "Leave react alone.") =>
  requester.propose(AGENT_NAME, text, {
    skill: MAINTAIN_REPOSITORY_SKILL_NAME,
    subscribe: false,
    input,
  });

const scheduleUpkeep = (
  expression: string,
  timeZone = "UTC",
  input: JsonObject = { repository: "acme/widgets" },
) =>
  requester.schedule(AGENT_NAME, "Leave react alone.", {
    skill: MAINTAIN_REPOSITORY_SKILL_NAME,
    input,
    cron: { expression, timeZone },
  });

const firstRun = async (input?: JsonObject) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

  const schedule = await scheduleUpkeep("0 6 * * *", "UTC", input);
  const next = schedule.runs()[Symbol.asyncIterator]().next();

  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  vi.useRealTimers();

  const { value: run } = await next;

  return run;
};

const proposal = {
  text: "Keep the repository healthy",
  input: { repository: "acme/widgets" },
};

beforeEach(async () => {
  vi.resetAllMocks();

  sandbox = fakeSandbox(
    { [PULL_REQUEST_FILE_PATH]: { title: "Upgrade zod from 4.1.0 to 4.6.7" } },
    {
      commitCount: 1,
      summary: "Upgraded zod.\n\nLeft for later: vitest is two majors behind.",
    },
  );

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);

  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    sandbox as unknown as CodingSandbox,
  );

  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "createPullRequest").mockResolvedValue({
    number: 12,
    url: PULL_REQUEST_URL,
  });

  vi.spyOn(GitHubServices, "addLabels").mockResolvedValue();
  vi.spyOn(GitHubServices, "findOpenPullRequest").mockResolvedValue(undefined);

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

describe("Maintain Repository", () => {
  it("does one piece of upkeep on a branch of its own and opens one pull request with it", async () => {
    const task = await maintain({
      repository: "acme/widgets",
      draft: true,
      labels: ["upkeep"],
    });

    const artifacts = await task.result();
    const { prompt } = sandbox.code.mock.calls[0]![0];

    const request = sandbox.writeFiles.mock.calls
      .flatMap(([files]) => files)
      .find(({ path }) => path === REQUEST_FILE_PATH);

    expect(GitHubServices.waitForAccess).toHaveBeenCalledWith(
      expect.anything(),
      "gh-test-token",
      REF,
      "push",
    );

    expect(CodingSandbox.boot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        job: "pullRequest",
        baseBranch: "main",
        branch: `agentjam/${task.id.slice(0, 8)}`,
        target: { kind: "new", stackedOn: undefined },
        session: { id: sessionId(task.id), forkFrom: undefined },
        keepsLedger: true,
      }),
    );

    expect(prompt).toContain("Do one piece of upkeep on this repository");

    expect(prompt).toContain(
      "Do the first of these that the repository needs, and only that one:",
    );

    expect(prompt).not.toContain("Leave react alone.");
    expect(request?.data).toBe("Leave react alone.\n");

    expect(GitHubServices.createPullRequest).toHaveBeenCalledExactlyOnceWith(
      "gh-test-token",
      REF,
      expect.objectContaining({
        base: "main",
        draft: true,
        title: "Upgrade zod from 4.1.0 to 4.6.7",
      }),
    );

    expect(GitHubServices.addLabels).toHaveBeenCalledWith(
      "gh-test-token",
      REF,
      12,
      ["upkeep"],
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      `Opened the draft ${PULL_REQUEST_URL}`,
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "Left for later: vitest is two majors behind.",
    );

    expect(
      JSON.parse(textArtifact(artifacts, "pull-request.json")),
    ).toMatchObject({ number: 12 });
  });

  it("records the pull request as upkeep, so a later scheduled run can tell it is still open", async () => {
    const task = await maintain({ repository: "acme/widgets" });

    await task.result();

    expect(ConversationCommands.record).toHaveBeenCalledExactlyOnceWith({
      principal: "guest:alice",
      repositoryId: REPOSITORY.id,
      pullRequest: 12,
      sessionId: sessionId(task.id),
      branch: `agentjam/${task.id.slice(0, 8)}`,
      purpose: "maintenance",
    });
  });

  it("holds pi to the kind of upkeep the input's focus names, on the branch it names", async () => {
    const task = await maintain({
      repository: "acme/widgets",
      focus: "flaky-tests",
      baseBranch: "develop",
    });

    await task.result();

    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(prompt).toContain("The requester chose the upkeep: repair one test");
    expect(prompt).toContain("the repair-flaky-tests skill");
    expect(prompt).not.toContain("upgrade-dependencies");

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({ baseBranch: "develop" }),
    );
  });

  it("opens no pull request when pi found nothing to do", async () => {
    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      fakeSandbox(
        {},
        { commitCount: 0, summary: "Nothing is behind and no test is flaky." },
      ) as unknown as CodingSandbox,
    );

    const artifacts = await (
      await maintain({ repository: "acme/widgets" })
    ).result();

    expect(GitHubServices.createPullRequest).not.toHaveBeenCalled();
    expect(ConversationCommands.record).not.toHaveBeenCalled();

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "Nothing is behind and no test is flaky.",
    );
  });

  it("never checks for earlier upkeep on a one-off task, which the requester asked for by hand", async () => {
    vi.mocked(ConversationCommands.findLatest).mockResolvedValue(
      RECORDED as never,
    );

    vi.mocked(GitHubServices.findOpenPullRequest).mockResolvedValue({
      number: 9,
      url: "https://github.com/acme/widgets/pull/9",
    });

    await (await maintain({ repository: "acme/widgets" })).result();

    expect(ConversationCommands.findLatest).not.toHaveBeenCalled();
    expect(GitHubServices.createPullRequest).toHaveBeenCalledTimes(1);
  });

  it("subscribes a one-off's requester to the reviews of the pull request it opens", async () => {
    vi.spyOn(ReviewWatchServices, "watch").mockResolvedValue({});

    const task = await requester.propose(AGENT_NAME, "Leave react alone.", {
      skill: MAINTAIN_REPOSITORY_SKILL_NAME,
      input: { repository: "acme/widgets" },
    });

    expect(await task.getSubscription()).toMatchObject({
      skill: MONITOR_REVIEWS_SKILL_NAME,
      trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
    });

    expect(textArtifact(await task.result(), "pull-request.md")).not.toContain(
      "schedule_task",
    );
  });

  it("continues the conversation of the task a follow-up follows up on", async () => {
    const first = await maintain({ repository: "acme/widgets" });

    await first.result();

    const followUp = await requester.propose(AGENT_NAME, "Upgrade lodash too", {
      skill: MAINTAIN_REPOSITORY_SKILL_NAME,
      follows: first.id,
      subscribe: false,
      input: { repository: "acme/widgets" },
    });

    await followUp.result();

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({
        session: {
          id: sessionId(followUp.id),
          forkFrom: sessionId(first.id),
        },
      }),
    );
  });

  it("refuses input that picks a pull request, a stack or an issue, which upkeep never has", () => {
    const parsed = maintainRepositoryInputSchema.parse({
      repository: "acme/widgets",
      pullRequest: 3,
      stackOn: 4,
      continueFrom: "4f9d7f0c-6f0a-4b4b-9d55-2f0e6f3a9b11",
      linkIssue: {
        url: "https://github.com/acme/widgets/issues/3",
        closes: true,
      },
    });

    expect(parsed).toEqual({
      repository: "acme/widgets",
      model: expect.any(String),
      thinkingLevel: "medium",
      monitorCi: false,
      draft: false,
      labels: [],
    });

    expect(() =>
      maintainRepositoryInputSchema.parse({
        repository: "acme/widgets",
        focus: "refactoring",
      }),
    ).toThrow("Invalid option");
  });
});

describe("the model Maintain Repository runs on", () => {
  it.each(["gpt-6.2-astra", "claude-fable-5-2", "gemini-pro-latest"])(
    "is the input's, %s, for the whole task",
    async (model) => {
      await (await maintain({ repository: "acme/widgets", model })).result();

      expect(CodingSandbox.supportsModel).toHaveBeenCalledExactlyOnceWith(
        model,
      );

      expect(CodingSandbox.boot).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ model }),
      );
    },
  );

  it("is the default one when the input names none", async () => {
    await (await maintain({ repository: "acme/widgets" })).result();

    expect(DEFAULT_MODEL).toBe("gpt-6.1-sol");

    expect(CodingSandbox.boot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: DEFAULT_MODEL }),
    );
  });

  it("is refused, before the repository is reached or a sandbox boots, when the operator stored no key for it", async () => {
    vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(false);

    const task = await maintain({
      repository: "acme/widgets",
      model: "claude-opus-5-5",
    });

    await expect(task.result()).rejects.toThrow(
      "claude-opus-5-5 isn't available, since the agent's operator hasn't stored its provider's API key.",
    );

    expect(GitHubServices.waitForAccess).not.toHaveBeenCalled();
    expect(CodingSandbox.boot).not.toHaveBeenCalled();
  });

  it("is any model the coder supports, and no other", () => {
    for (const model of SUPPORTED_MODELS) {
      expect(
        maintainRepositoryInputSchema.parse({
          repository: "acme/widgets",
          model,
        }).model,
      ).toBe(model);
    }

    expect(
      maintainRepositoryInputSchema.safeParse({
        repository: "acme/widgets",
        model: "gpt-4o",
      }).success,
    ).toBe(false);
  });
});

describe("Maintain Repository on a cron", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs on the model the schedule's input names", async () => {
    const run = await firstRun({
      repository: "acme/widgets",
      model: "claude-fable-5-2",
    });

    await run.result();

    expect(CodingSandbox.boot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: "claude-fable-5-2" }),
    );
  });

  it("does nothing, at no cost, while the upkeep pull request an earlier run opened is still open", async () => {
    vi.mocked(ConversationCommands.findLatest).mockResolvedValue(
      RECORDED as never,
    );

    vi.mocked(GitHubServices.findOpenPullRequest).mockResolvedValue({
      number: 9,
      url: "https://github.com/acme/widgets/pull/9",
    });

    const run = await firstRun();
    const artifacts = await run.result();

    expect(ConversationCommands.findLatest).toHaveBeenCalledWith({
      principal: "guest:alice",
      repositoryId: REPOSITORY.id,
      purpose: "maintenance",
    });

    expect(GitHubServices.findOpenPullRequest).toHaveBeenCalledWith(
      "gh-test-token",
      REF,
      "agentjam/earlier1",
    );

    expect(textArtifact(artifacts, "pull-request.md")).toBe(
      "Nothing was done: the last upkeep pull request, https://github.com/acme/widgets/pull/9, is still open. " +
        "Once it's merged or closed, the next run takes the next piece of upkeep.",
    );

    expect(CodingSandbox.boot).not.toHaveBeenCalled();
    expect(GitHubServices.createPullRequest).not.toHaveBeenCalled();
  });

  it("takes the next piece of upkeep once that pull request is merged or closed", async () => {
    vi.mocked(ConversationCommands.findLatest).mockResolvedValue(
      RECORDED as never,
    );

    const run = await firstRun();

    await run.result();

    expect(GitHubServices.createPullRequest).toHaveBeenCalledTimes(1);

    expect(ConversationCommands.record).toHaveBeenCalledWith(
      expect.objectContaining({ pullRequest: 12, purpose: "maintenance" }),
    );
  });

  it("tells the requester how to schedule the review watch, which a scheduled run can't subscribe them to", async () => {
    const run = await firstRun();
    const report = textArtifact(await run.result(), "pull-request.md");

    expect(ReviewWatchCommands.isWatching).not.toHaveBeenCalled();

    expect(report).toContain(
      `schedule this agent's "${MONITOR_REVIEWS_SKILL_NAME}" skill with the schedule_task tool on its "${REVIEW_FEEDBACK_TRIGGER_NAME}" trigger, with config {"repository":"acme/widgets","pullRequest":12}.`,
    );
  });

  it("goes ahead when the recorded branch now holds another pull request", async () => {
    vi.mocked(ConversationCommands.findLatest).mockResolvedValue(
      RECORDED as never,
    );

    vi.mocked(GitHubServices.findOpenPullRequest).mockResolvedValue({
      number: 31,
      url: "https://github.com/acme/widgets/pull/31",
    });

    const run = await firstRun();

    await run.result();

    expect(GitHubServices.createPullRequest).toHaveBeenCalledTimes(1);
  });

  it("takes a daily or rarer cron, in a time zone whose clocks change too", async () => {
    await expect(scheduleUpkeep("0 6 * * *")).resolves.toBeDefined();

    await expect(
      scheduleUpkeep("0 6 * * *", "America/New_York"),
    ).resolves.toBeDefined();

    await expect(scheduleUpkeep("0 6 1 * *")).resolves.toBeDefined();
  });

  it("refuses a cron that runs more than once a day", async () => {
    await expect(scheduleUpkeep("0 * * * *")).rejects.toThrow(
      TaskRejectedError,
    );

    await expect(scheduleUpkeep("0 6,18 * * *")).rejects.toThrow(
      "runs at most once a day",
    );
  });

  it("refuses every trigger", async () => {
    await expect(
      requester.schedule(AGENT_NAME, proposal.text, {
        skill: MAINTAIN_REPOSITORY_SKILL_NAME,
        input: proposal.input,
        trigger: { name: "ci_failed", config: { repository: "acme/widgets" } },
      }),
    ).rejects.toThrow('has no trigger named "ci_failed" for this skill');

    const task = await maintain(proposal.input, proposal.text);

    await task.result();
  });
});
