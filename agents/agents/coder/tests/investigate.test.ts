import { foldUpdates, watchUpdates } from "@agentjam/lib-testing";
import {
  attachment,
  create,
  MemoryRelay,
  type Agent,
  type JsonObject,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME, INVESTIGATE_SKILL_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { investigateInputSchema } from "../src/agent/skills/investigate.js";
import { GitHubServices } from "../src/github/services.js";
import { INVESTIGATION_FILE_PATH } from "../src/pi/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import {
  ATTACHMENTS_DIRECTORY,
  EVIDENCE_DIRECTORY,
  RECORDINGS_DIRECTORY,
  REQUEST_FILE_PATH,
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

vi.mock("../src/credentials/commands.js");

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

const INVESTIGATION = {
  realBug: true,
  rootCause: "applyCoupon trims a code that may be undefined.",
  confidence: "high",
  suggestedFix: "Return early when the coupon code is missing.",
  files: ["src/checkout/coupon.ts"],
};

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;

const useSandbox = (sandbox: FakeSandbox) => {
  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    sandbox as unknown as CodingSandbox,
  );

  return sandbox;
};

const investigate = async (input: JsonObject) => {
  const task = await requester.propose(
    AGENT_NAME,
    "Checkout crashes with TypeError: Cannot read properties of undefined (reading 'trim')",
    { skill: INVESTIGATE_SKILL_NAME, input },
  );

  return task.result();
};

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

describe("Investigate", () => {
  it("delivers the investigation as JSON and Markdown without pushing", async () => {
    const sandbox = useSandbox(
      fakeSandbox(
        { [INVESTIGATION_FILE_PATH]: INVESTIGATION },
        { summary: "Reproduced it with a failing test." },
      ),
    );

    const artifacts = await investigate({ repository: "acme/widgets" });

    expect(JSON.parse(textArtifact(artifacts, "investigation.json"))).toEqual(
      INVESTIGATION,
    );

    expect(textArtifact(artifacts, "investigation.md")).toContain(
      "Reproduced it with a failing test.",
    );

    expect(GitHubServices.waitForAccess).toHaveBeenCalledWith(
      expect.anything(),
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      "read",
    );

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        job: "investigation",
        session: {
          id: expect.stringMatching(/^[A-Za-z0-9.-]+$/),
          forkFrom: undefined,
        },
        baseBranch: "main",
        target: { kind: "new", stackedOn: undefined },
      }),
    );

    expect(sandbox.push).not.toHaveBeenCalled();
    expect(sandbox.snapshot).toHaveBeenCalledWith({ keepsCheckout: true });
    expect(sandbox.keep).toHaveBeenCalled();
  });

  it("delivers the outputs and the recording pi left before the investigation, and lists the recording in its report", async () => {
    const sandbox = useSandbox(
      fakeSandbox({ [INVESTIGATION_FILE_PATH]: INVESTIGATION }),
    );

    const webm = new Uint8Array([...WEBM_SIGNATURE, 9, 9]);

    sandbox.listFiles.mockImplementation(async (directory) =>
      directory === RECORDINGS_DIRECTORY
        ? [{ name: "crash.webm", bytes: webm.length }]
        : [],
    );

    sandbox.readStream.mockImplementation(() =>
      (async function* () {
        yield webm;
      })(),
    );

    const artifacts = await investigate({ repository: "acme/widgets" });

    expect(artifacts.map(({ name }) => name)).toEqual([
      "crash.webm",
      "investigation.json",
      "investigation.md",
    ]);

    expect(sandbox.deliverOutputs).toHaveBeenCalledOnce();

    expect(textArtifact(artifacts, "investigation.md")).toContain(
      "## Recordings\n\n**Delivered with this report**\n\n- `crash.webm`",
    );
  });

  it("shows each phase and each of pi's tool calls working, then settles them to what they did", async () => {
    const sandbox = useSandbox(
      fakeSandbox({ [INVESTIGATION_FILE_PATH]: INVESTIGATION }),
    );

    sandbox.code.mockImplementationOnce(async ({ onUpdate }) => {
      onUpdate("Running pnpm test", { status: "working", key: "call" });
      onUpdate("Ran pnpm test", { status: "completed", key: "call" });

      return {
        summary: "Reproduced it.",
        failure: undefined,
        commitCount: 0,
        question: undefined,
        gate: undefined,
      };
    });

    const task = await requester.propose(AGENT_NAME, "Is this a real bug?", {
      skill: INVESTIGATE_SKILL_NAME,
      input: { repository: "acme/widgets" },
    });

    const updates = watchUpdates(task);
    await task.result();

    expect(
      foldUpdates(updates).map(({ text, status }) => [text, status]),
    ).toEqual([
      ["Started a sandbox for acme/widgets", "completed"],
      [expect.stringMatching(/^Investigated \S+ with /), "completed"],
      ["Ran pnpm test", "completed"],
    ]);
  });

  it("unpacks the evidence archive into the task directory and points pi at it", async () => {
    const sandbox = useSandbox(
      fakeSandbox({ [INVESTIGATION_FILE_PATH]: INVESTIGATION }),
    );

    const task = await requester.propose(AGENT_NAME, "Is this a real bug?", {
      skill: INVESTIGATE_SKILL_NAME,
      input: { repository: "acme/widgets" },
      attachments: [
        attachment("zip bytes", {
          name: "evidence.zip",
          mimeType: "application/zip",
        }),
      ],
    });

    await task.result();

    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(sandbox.writeFiles).toHaveBeenCalledWith([
      { path: REQUEST_FILE_PATH, data: "Is this a real bug?\n" },
    ]);

    expect(sandbox.unpack).toHaveBeenCalledExactlyOnceWith(
      `${ATTACHMENTS_DIRECTORY}/evidence.zip`,
      EVIDENCE_DIRECTORY,
    );

    expect(prompt).toContain(
      `${EVIDENCE_DIRECTORY}/ holds evidence.zip unpacked`,
    );

    expect(prompt).not.toContain("Is this a real bug?");
  });

  it("sets the investigation as the task's structured output", async () => {
    useSandbox(fakeSandbox({ [INVESTIGATION_FILE_PATH]: INVESTIGATION }));

    const task = await requester.propose(AGENT_NAME, "Is this a real bug?", {
      skill: INVESTIGATE_SKILL_NAME,
      input: { repository: "acme/widgets" },
    });

    expect(await task.getOutput()).toEqual(INVESTIGATION);
  });

  it("investigates an open pull request's branch", async () => {
    useSandbox(fakeSandbox({ [INVESTIGATION_FILE_PATH]: INVESTIGATION }));

    const pullRequest = {
      number: 9,
      url: "https://github.com/acme/widgets/pull/9",
      headBranch: "feature",
      baseBranch: "main",
    };

    vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue(pullRequest);

    await investigate({ repository: "acme/widgets", pullRequest: 9 });

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: "feature",
        target: { kind: "existing", pullRequest },
      }),
    );
  });

  it("fails when pi never writes a valid investigation file", async () => {
    const sandbox = useSandbox(
      fakeSandbox({ [INVESTIGATION_FILE_PATH]: { realBug: "maybe" } }),
    );

    await expect(investigate({ repository: "acme/widgets" })).rejects.toThrow(
      "without a valid investigation.json",
    );

    expect(sandbox.keep).toHaveBeenCalled();
  });
});

describe("investigateInputSchema", () => {
  it("defaults the model", () => {
    expect(
      investigateInputSchema.parse({ repository: "acme/widgets" }).model,
    ).toBe("gpt-6.1-sol");
  });

  it("rejects both a base branch and a pull request", () => {
    expect(
      investigateInputSchema.safeParse({
        repository: "acme/widgets",
        baseBranch: "main",
        pullRequest: 9,
      }).success,
    ).toBe(false);
  });
});
