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
  EXPLORE_REPOSITORY_SKILL_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  PLAN_CHANGE_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { exploreRepositoryInputSchema } from "../src/agent/skills/exploreRepository.js";
import { investigateInputSchema } from "../src/agent/skills/investigate.js";
import { planChangeInputSchema } from "../src/agent/skills/planChange.js";
import { GitHubServices } from "../src/github/services.js";
import {
  ANSWER_FILE_PATH,
  DEFAULT_MODEL,
  PLAN_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
  SUPPORTED_MODELS,
} from "../src/pi/constants.js";
import { sessionId } from "../src/pi/utils.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import type { ListedFile } from "../src/sandbox/types.js";
import {
  ATTACHMENTS_DIRECTORY,
  LEDGER_FILE_PATH,
  PNG_SIGNATURE,
  PREVIOUS_DIRECTORY,
  RECORDINGS_DIRECTORY,
  REQUEST_FILE_PATH,
  SHOTS_DIRECTORY,
  WEBM_SIGNATURE,
} from "../src/task/constants.js";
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

const PLAN = {
  summary: "Trim coupon codes before they're looked up, in two steps.",
  steps: [
    {
      title: "Trim the code in applyCoupon",
      description:
        "In src/checkout/coupon.ts, trim the code before the lookup.",
      acceptance: ["A code with spaces around it is accepted"],
    },
    {
      title: "Refuse an empty code",
      description:
        "Answer 422 from POST /coupons when the trimmed code is empty.",
      acceptance: [
        "POST /coupons with a blank code answers 422",
        "No lookup is made for it",
      ],
    },
  ],
  openQuestions: [
    "Should codes be case-insensitive? I'd keep them as they are.",
  ],
};

const ANSWER = "Sessions are stored in Redis, by `src/session/store.ts:14`.";

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;

const useSandbox = (sandbox: FakeSandbox) => {
  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    sandbox as unknown as CodingSandbox,
  );

  return sandbox;
};

const propose = (skill: string, text: string, input: JsonObject) =>
  requester.propose(AGENT_NAME, text, { skill, input, subscribe: false });

const listInputKeys = (schema: typeof investigateInputSchema) =>
  Object.keys(schema.parse({ repository: "acme/widgets" })).toSorted();

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);
  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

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

describe("Plan Change", () => {
  it("delivers the plan as JSON and Markdown from a read-only run that keeps its conversation", async () => {
    const sandbox = useSandbox(fakeSandbox({ [PLAN_FILE_PATH]: PLAN }));

    const task = await propose(PLAN_CHANGE_SKILL_NAME, "Trim coupon codes", {
      repository: "acme/widgets",
      model: "claude-opus-5-5",
    });

    const artifacts = await task.result();
    const report = textArtifact(artifacts, "plan.md");

    expect(JSON.parse(textArtifact(artifacts, "plan.json"))).toEqual(PLAN);
    expect(await task.getOutput()).toEqual(PLAN);
    expect(report).toContain("# Plan for acme/widgets");
    expect(report).toContain("### 2. Refuse an empty code");
    expect(report).toContain("- POST /coupons with a blank code answers 422");

    expect(report).toContain(
      "## Open questions\n\n- Should codes be case-insensitive?",
    );

    expect(GitHubServices.waitForAccess).toHaveBeenCalledWith(
      expect.anything(),
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      "read",
    );

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        job: "plan",
        model: "claude-opus-5-5",
        session: { id: sessionId(task.id), forkFrom: undefined },
        keepsLedger: false,
        baseBranch: "main",
      }),
    );

    expect(sandbox.code.mock.calls[0]![0].prompt).toContain(REQUEST_FILE_PATH);
    expect(sandbox.push).not.toHaveBeenCalled();
    expect(sandbox.snapshot).toHaveBeenCalled();
    expect(sandbox.keep).toHaveBeenCalled();
  });

  it("gives pi the files sent with the request, and the acceptance rows the planned change must meet", async () => {
    const sandbox = useSandbox(fakeSandbox({ [PLAN_FILE_PATH]: PLAN }));
    const ledger = { rows: [{ id: "r1", text: "A padded code is accepted" }] };

    const task = await requester.propose(AGENT_NAME, "Trim coupon codes", {
      skill: PLAN_CHANGE_SKILL_NAME,
      subscribe: false,
      input: { repository: "acme/widgets" },
      attachments: [
        attachment("# Coupons\n\nCodes are entered by hand.", {
          name: "feature-planning.md",
          mimeType: "text/markdown",
        }),
        attachment(JSON.stringify(ledger), {
          name: "ledger.json",
          mimeType: "application/json",
        }),
      ],
    });

    await task.result();

    const written = sandbox.writeFiles.mock.calls.flatMap(([files]) => files);
    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(written.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        `${ATTACHMENTS_DIRECTORY}/feature-planning.md`,
        LEDGER_FILE_PATH,
      ]),
    );

    expect(prompt).toContain("feature-planning.md");

    expect(prompt).toContain(
      `${LEDGER_FILE_PATH} holds the 1 acceptance row the change you plan must meet`,
    );

    expect(prompt).not.toContain("Codes are entered by hand");
  });

  it("fails when pi never writes a plan in the contract's shape", async () => {
    const sandbox = useSandbox(
      fakeSandbox({
        [PLAN_FILE_PATH]: { summary: "Trim codes", steps: [{ title: "Trim" }] },
      }),
    );

    const task = await propose(PLAN_CHANGE_SKILL_NAME, "Trim coupon codes", {
      repository: "acme/widgets",
    });

    await expect(task.result()).rejects.toThrow("without a valid plan.json");
    expect(sandbox.keep).toHaveBeenCalled();
  });

  it("leaves a conversation an Implement Change task continues from", async () => {
    useSandbox(fakeSandbox({ [PLAN_FILE_PATH]: PLAN }));

    const planned = await propose(PLAN_CHANGE_SKILL_NAME, "Trim coupon codes", {
      repository: "acme/widgets",
    });

    await planned.result();

    const sandbox = useSandbox(
      fakeSandbox(
        { [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" } },
        { commitCount: 1 },
      ),
    );

    sandbox.continuesEarlierSession.mockResolvedValue(true);

    vi.spyOn(GitHubServices, "createPullRequest").mockResolvedValue({
      number: 5,
      url: "https://github.com/acme/widgets/pull/5",
    });

    const opened = await propose(
      IMPLEMENT_CHANGE_SKILL_NAME,
      "Carry out the plan",
      {
        repository: "acme/widgets",
        continueFrom: planned.id,
      },
    );

    const artifacts = await opened.result();

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({
        job: "pullRequest",
        session: { id: sessionId(opened.id), forkFrom: sessionId(planned.id) },
      }),
    );

    expect(sandbox.code.mock.calls[0]![0].prompt).toContain(
      "such as an investigation, a plan, an answer, a review or a change",
    );

    expect(textArtifact(artifacts, "pull-request.md")).not.toContain(
      "earlier conversation",
    );
  });

  it("revises the plan a follow-up follows up on, from that plan and the conversation that wrote it", async () => {
    useSandbox(fakeSandbox({ [PLAN_FILE_PATH]: PLAN }));

    const planned = await propose(PLAN_CHANGE_SKILL_NAME, "Trim coupon codes", {
      repository: "acme/widgets",
      model: "claude-opus-5-5",
    });

    await planned.result();

    const revised = { ...PLAN, openQuestions: [] };
    const sandbox = useSandbox(fakeSandbox({ [PLAN_FILE_PATH]: revised }));

    sandbox.continuesEarlierSession.mockResolvedValue(true);

    const followUp = await requester.propose(
      AGENT_NAME,
      "Keep codes case-sensitive, and settle that open question",
      { skill: PLAN_CHANGE_SKILL_NAME, follows: planned.id, subscribe: false },
    );

    const artifacts = await followUp.result();
    const written = sandbox.writeFiles.mock.calls.flatMap(([files]) => files);
    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(JSON.parse(textArtifact(artifacts, "plan.json"))).toEqual(revised);

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({
        job: "plan",
        model: "claude-opus-5-5",
        session: {
          id: sessionId(followUp.id),
          forkFrom: sessionId(planned.id),
        },
      }),
    );

    expect(written).toEqual(
      expect.arrayContaining([
        {
          path: REQUEST_FILE_PATH,
          data: "Keep codes case-sensitive, and settle that open question\n",
        },
        {
          path: `${PREVIOUS_DIRECTORY}/request.md`,
          data: "Trim coupon codes\n",
        },
        {
          path: `${PREVIOUS_DIRECTORY}/plan.json`,
          data: JSON.stringify(PLAN, null, 2),
        },
        expect.objectContaining({ path: `${PREVIOUS_DIRECTORY}/plan.md` }),
      ]),
    );

    expect(prompt).toContain(
      "such as an investigation, a plan, an answer, a review or a change",
    );

    expect(prompt).toContain(
      `This task follows up on an earlier "${PLAN_CHANGE_SKILL_NAME}" task of yours, ${planned.id}:\n- It completed.`,
    );

    expect(prompt).toContain(
      `${PREVIOUS_DIRECTORY}/ holds what it delivered: plan.md, plan.json.`,
    );

    expect(prompt).toContain("revise it rather than writing a new one");
  });

  it("gives pi the earlier plan even when the conversation that wrote it is gone", async () => {
    useSandbox(fakeSandbox({ [PLAN_FILE_PATH]: PLAN }));

    const planned = await propose(PLAN_CHANGE_SKILL_NAME, "Trim coupon codes", {
      repository: "acme/widgets",
    });

    await planned.result();

    const sandbox = useSandbox(fakeSandbox({ [PLAN_FILE_PATH]: PLAN }));

    const followUp = await requester.propose(
      AGENT_NAME,
      "Keep codes case-sensitive",
      { skill: PLAN_CHANGE_SKILL_NAME, follows: planned.id, subscribe: false },
    );

    await followUp.result();

    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(prompt).not.toContain(
      "such as an investigation, a plan, an answer, a review or a change",
    );

    expect(prompt).toContain(`${PREVIOUS_DIRECTORY}/request.md`);
    expect(prompt).toContain("plan.json");
  });
});

describe("Explore Repository", () => {
  it("delivers the answer from a read-only run in a session named for the task, on the task's model", async () => {
    const sandbox = useSandbox(fakeSandbox({ [ANSWER_FILE_PATH]: ANSWER }));

    const task = await propose(
      EXPLORE_REPOSITORY_SKILL_NAME,
      "Where are sessions stored?",
      {
        repository: "acme/widgets",
        model: "claude-opus-5-5",
      },
    );

    const artifacts = await task.result();

    expect(textArtifact(artifacts, "answer.md")).toBe(ANSWER);

    expect(
      artifacts.map((artifact) => artifact.type === "text" && artifact.name),
    ).toEqual(["answer.md"]);

    expect(GitHubServices.waitForAccess).toHaveBeenCalledWith(
      expect.anything(),
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      "read",
    );

    expect(CodingSandbox.supportsModel).toHaveBeenCalledWith("claude-opus-5-5");

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        job: "exploration",
        model: "claude-opus-5-5",
        session: { id: sessionId(task.id), forkFrom: undefined },
        keepsLedger: false,
      }),
    );

    expect(sandbox.push).not.toHaveBeenCalled();
    expect(sandbox.keep).toHaveBeenCalled();
  });

  it("delivers the screenshots and recordings pi took with the answer, and says which it left out", async () => {
    const sandbox = useSandbox(fakeSandbox({ [ANSWER_FILE_PATH]: ANSWER }));
    const png = new Uint8Array([...PNG_SIGNATURE, 7, 7]);
    const webm = new Uint8Array([...WEBM_SIGNATURE, 9, 9]);

    const listings: Record<string, ListedFile[]> = {
      [SHOTS_DIRECTORY]: [{ name: "graph.png", bytes: png.length }],
      [RECORDINGS_DIRECTORY]: [
        { name: "graph.webm", bytes: webm.length },
        { name: "mislabeled.webm", bytes: png.length },
      ],
    };

    sandbox.listFiles.mockImplementation(
      async (directory) => listings[directory] ?? [],
    );

    sandbox.readBytes.mockResolvedValue(png);

    sandbox.readStream.mockImplementation((path) =>
      (async function* () {
        yield path.endsWith("graph.webm") ? webm : png;
      })(),
    );

    const task = await propose(
      EXPLORE_REPOSITORY_SKILL_NAME,
      "Show me how the delegation graph animates",
      { repository: "acme/widgets" },
    );

    const artifacts = await task.result();
    const files = artifacts.filter((artifact) => artifact.type === "file");
    const video = files.find(({ name }) => name === "graph.webm")!;

    expect(
      files.map(({ name, mimeType, key }) => [name, mimeType, key]),
    ).toEqual([
      ["graph.png", "image/png", "screenshot-graph"],
      ["graph.webm", "video/webm", "recording-graph"],
    ]);

    expect(
      new Uint8Array(await new Response(video.stream()).arrayBuffer()),
    ).toEqual(webm);

    expect(textArtifact(artifacts, "answer.md")).toBe(
      `${ANSWER}\n\n` +
        "## Screenshots\n\n**Delivered with this report**\n\n- `graph.png`\n\n" +
        "## Recordings\n\n**Delivered with this report**\n\n- `graph.webm`\n\n" +
        "**Not delivered**\n\n- `mislabeled.webm`: it couldn't be read as a WebM video.",
    );
  });

  it("explores an open pull request's branch", async () => {
    useSandbox(fakeSandbox({ [ANSWER_FILE_PATH]: ANSWER }));

    const pullRequest = {
      number: 9,
      url: "https://github.com/acme/widgets/pull/9",
      headBranch: "feature",
      baseBranch: "main",
    };

    vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue(pullRequest);

    const task = await propose(
      EXPLORE_REPOSITORY_SKILL_NAME,
      "What does this branch change?",
      {
        repository: "acme/widgets",
        pullRequest: 9,
      },
    );

    await task.result();

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: "feature",
        target: { kind: "existing", pullRequest },
      }),
    );
  });

  it("continues the conversation that answered the question a follow-up follows up on", async () => {
    useSandbox(fakeSandbox({ [ANSWER_FILE_PATH]: ANSWER }));

    const answered = await propose(
      EXPLORE_REPOSITORY_SKILL_NAME,
      "Where are sessions stored?",
      { repository: "acme/widgets" },
    );

    await answered.result();

    const sandbox = useSandbox(fakeSandbox({ [ANSWER_FILE_PATH]: ANSWER }));

    sandbox.continuesEarlierSession.mockResolvedValue(true);

    const followUp = await requester.propose(
      AGENT_NAME,
      "And how long are they kept?",
      {
        skill: EXPLORE_REPOSITORY_SKILL_NAME,
        follows: answered.id,
        subscribe: false,
        input: { repository: "acme/widgets" },
      },
    );

    await followUp.result();

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({
        job: "exploration",
        session: {
          id: sessionId(followUp.id),
          forkFrom: sessionId(answered.id),
        },
      }),
    );

    expect(sandbox.code.mock.calls[0]![0].prompt).toContain(
      "<New task in this conversation>",
    );
  });

  it("fails when pi never writes an answer", async () => {
    const sandbox = useSandbox(fakeSandbox());

    const task = await propose(
      EXPLORE_REPOSITORY_SKILL_NAME,
      "Where are sessions stored?",
      { repository: "acme/widgets" },
    );

    await expect(task.result()).rejects.toThrow("without an answer.md");
    expect(sandbox.keep).toHaveBeenCalled();
  });
});

describe.each([
  {
    skill: PLAN_CHANGE_SKILL_NAME,
    schema: planChangeInputSchema,
    files: { [PLAN_FILE_PATH]: PLAN },
  },
  {
    skill: EXPLORE_REPOSITORY_SKILL_NAME,
    schema: exploreRepositoryInputSchema,
    files: { [ANSWER_FILE_PATH]: ANSWER },
  },
])("the model $skill runs on", ({ skill, schema, files }) => {
  it.each(["gpt-6.2-astra", "claude-fable-5-2", "gemini-flash-latest"])(
    "is the input's, %s, for the whole task",
    async (model) => {
      useSandbox(fakeSandbox(files));

      const task = await propose(skill, "Trim coupon codes", {
        repository: "acme/widgets",
        model,
      });

      await task.result();

      expect(CodingSandbox.supportsModel).toHaveBeenCalledExactlyOnceWith(
        model,
      );

      expect(CodingSandbox.boot).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ model }),
      );
    },
  );

  it("is the default one when the input names none", async () => {
    useSandbox(fakeSandbox(files));

    const task = await propose(skill, "Trim coupon codes", {
      repository: "acme/widgets",
    });

    await task.result();

    expect(DEFAULT_MODEL).toBe("gpt-6.1-sol");

    expect(CodingSandbox.boot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: DEFAULT_MODEL }),
    );
  });

  it("is refused, before the repository is reached or a sandbox boots, when the operator stored no key for it", async () => {
    vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(false);

    const task = await propose(skill, "Trim coupon codes", {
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
      expect(schema.parse({ repository: "acme/widgets", model }).model).toBe(
        model,
      );
    }

    expect(
      schema.safeParse({ repository: "acme/widgets", model: "gpt-4o" }).success,
    ).toBe(false);
  });
});

describe("proposals to plan or explore", () => {
  it.each([PLAN_CHANGE_SKILL_NAME, EXPLORE_REPOSITORY_SKILL_NAME])(
    "takes %s as a task or on a cron, but on no trigger",
    async (skill) => {
      const proposal = {
        text: "Trim coupon codes",
        input: { repository: "acme/widgets" },
      };

      const task = await propose(skill, proposal.text, proposal.input);

      await task.cancel("Only the proposal was checked");

      await expect(
        requester.schedule(AGENT_NAME, proposal.text, {
          skill,
          input: proposal.input,
          cron: { expression: "0 9 * * 1", timeZone: "UTC" },
        }),
      ).resolves.toBeDefined();

      await expect(
        requester.schedule(AGENT_NAME, proposal.text, {
          skill,
          input: proposal.input,
          trigger: { name: "pull_request_opened", config: {} },
        }),
      ).rejects.toThrow(
        'has no trigger named "pull_request_opened" for this skill',
      );
    },
  );

  it("takes Investigate's input for both", () => {
    expect(listInputKeys(planChangeInputSchema)).toEqual(
      listInputKeys(investigateInputSchema),
    );

    expect(listInputKeys(exploreRepositoryInputSchema)).toEqual(
      listInputKeys(investigateInputSchema),
    );

    expect(
      planChangeInputSchema.safeParse({
        repository: "acme/widgets",
        baseBranch: "main",
        pullRequest: 9,
      }).success,
    ).toBe(false);

    expect(
      exploreRepositoryInputSchema.parse({
        repository: "acme/widgets",
        baseBranch: "release",
        model: "gpt-6.1-sol",
      }),
    ).toEqual({
      repository: "acme/widgets",
      baseBranch: "release",
      model: "gpt-6.1-sol",
      thinkingLevel: "medium",
    });
  });
});
