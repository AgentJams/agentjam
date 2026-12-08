import { constructFakeStep, useMemoryMongo } from "@agentjam/lib-testing";
import type { IncomingTask } from "@agentjam/sdk";
import type * as E2b from "e2b";
import { Sandbox } from "e2b";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TaskCheckpointModel } from "../src/checkpoints/models.js";
import { database } from "../src/database/models.js";
import { GitHubServices } from "../src/github/services.js";
import { SESSIONS_DIRECTORY } from "../src/pi/constants.js";
import type { PiSession } from "../src/pi/types.js";
import { RunServices } from "../src/runs/services.js";
import type { Resumption, SandboxSession } from "../src/runs/types.js";
import { PI_PACKAGE, TEMPLATE_NAME } from "../src/sandbox/constants.js";
import type { CodingSandbox } from "../src/sandbox/services.js";
import { templateTag } from "../src/sandbox/template.js";
import { RepoSnapshotModel } from "../src/snapshots/models.js";
import {
  fakeRemote,
  isPiRun,
  remoteCommands,
  REPOSITORY,
  USER,
  type FakeRemote,
} from "./fakes.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return {
    ...actual,
    Sandbox: {
      create: vi.fn(),
      connect: vi.fn(),
      kill: vi.fn(),
      deleteSnapshot: vi.fn(),
    },
  };
});

const TEMPLATE = await templateTag();
const TEMPLATE_BUILD = `${TEMPLATE_NAME}:${TEMPLATE}`;
const OTHER_PI_PACKAGE = "@earendil-works/pi-coding-agent@1.5.2";
const OTHER_TEMPLATE = "0123456789ab";
const PRINCIPAL = "alice@example.com";
const SNAPSHOT_ID = "earlier-snapshot";
const RUNNING_SANDBOX_ID = "earlier-sandbox";

const CALLBACKS = {
  signal: new AbortController().signal,
  onUpdate: () => {},
  onCostCents: () => {},
  onEvent: () => {},
};

interface Observed {
  resumption: Resumption;
  continuesEarlierSession: boolean;
  forksSession: boolean;
  pi: string;
}

let remotes: FakeRemote[];

const sandboxHolding = (stored: string[]) => {
  const remote = fakeRemote((command) => {
    const listed = stored.find((id) =>
      command.startsWith(`ls -t ${SESSIONS_DIRECTORY}/*_${id}.jsonl`),
    );

    return listed
      ? {
          stdout: `${SESSIONS_DIRECTORY}/2026-11-26T10-00-00-000Z_${listed}.jsonl\n`,
        }
      : undefined;
  });

  remotes.push(remote);

  return remote as unknown as Sandbox;
};

const useE2b = (sessions: string[]) => {
  vi.mocked(Sandbox.create).mockImplementation(async (from) =>
    sandboxHolding(from === SNAPSHOT_ID ? sessions : []),
  );

  vi.mocked(Sandbox.connect).mockImplementation(async () =>
    sandboxHolding(sessions),
  );

  vi.mocked(Sandbox.kill).mockResolvedValue(true);
  vi.mocked(Sandbox.deleteSnapshot).mockResolvedValue(true);
};

const snapshotMadeWith = (fields: { piPackage?: string; template?: string }) =>
  RepoSnapshotModel.create({
    principal: PRINCIPAL,
    repositoryId: REPOSITORY.id,
    snapshotId: SNAPSHOT_ID,
    lastUsedAt: new Date(),
    ...fields,
  });

const checkpointOn = (template: string | undefined) =>
  TaskCheckpointModel.create({
    requester: "factory",
    taskId: "task-2",
    sandboxId: RUNNING_SANDBOX_ID,
    sandboxStartedAt: new Date(),
    baseSha: "base123",
    checkoutSha: "head123",
    ...(template && { template }),
  });

/**
 * Gives a task a sandbox the way every skill does, and runs pi in it once.
 *
 * @param session The session the task keeps, and the one it asks to continue from.
 * @param resumed Whether the task is an earlier attempt's, moved to this session.
 * @return What the task was told about its sandbox and its sessions, and the pi command it ran.
 */
const runTask = async (session: PiSession, resumed = false) => {
  const task = {
    id: "task-2",
    from: "factory",
    principal: PRINCIPAL,
    chain: { root: "task-2" },
    resumed,
    signal: new AbortController().signal,
    update: vi.fn(async () => {}),
    step: constructFakeStep([]),
    incrementCost: vi.fn(),
    openInbox: () => ({ take: () => [] }),
  } as unknown as IncomingTask;

  const sandboxSession: SandboxSession = {
    token: "gh-test-token",
    repository: REPOSITORY,
    plan: {
      target: { kind: "new", stackedOn: undefined },
      baseBranch: "main",
      branch: "agentjam/12345678",
      rewritable: true,
    },
    model: "gpt-6.1-sol",
    thinkingLevel: "medium",
    job: "pullRequest",
    session,
    continues: undefined,
    keepsLedger: false,
    maxPullRequests: 1,
    brief: {
      request: "Trim coupon codes",
      attachments: [],
      hasEvidence: false,
      ledger: undefined,
      previous: undefined,
    },
  };

  let observed: Observed | undefined;

  await RunServices.inSandbox(
    task,
    sandboxSession,
    async (sandbox: CodingSandbox, resumption) => {
      const continuesEarlierSession = await sandbox.continuesEarlierSession();
      const forksSession = await sandbox.forksSession();

      await sandbox.code({ prompt: "Trim coupon codes", ...CALLBACKS });

      observed = {
        resumption,
        continuesEarlierSession,
        forksSession,
        pi: remoteCommands(remotes.at(-1)!).find(isPiRun)!,
      };
    },
  );

  if (observed === undefined) {
    throw new Error("Expected the task's work to run");
  }

  return observed;
};

const bootedFrom = () =>
  vi.mocked(Sandbox.create).mock.calls.map(([from]) => from);

useMemoryMongo(database);

beforeEach(async () => {
  vi.resetAllMocks();
  await RepoSnapshotModel.deleteMany({});
  await TaskCheckpointModel.deleteMany({});

  remotes = [];
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("A task that continues an earlier task's conversation with continueFrom", () => {
  const SESSION = { id: "task-2", forkFrom: "investigation-1" };

  it("forks that conversation from a snapshot made by this pi version", async () => {
    useE2b(["investigation-1"]);
    await snapshotMadeWith({ piPackage: PI_PACKAGE, template: TEMPLATE });

    const { continuesEarlierSession, forksSession, pi } =
      await runTask(SESSION);

    expect(bootedFrom()).toEqual([SNAPSHOT_ID]);
    expect(continuesEarlierSession).toBe(true);
    expect(forksSession).toBe(true);

    expect(pi).toContain(
      `--fork '${SESSIONS_DIRECTORY}/2026-11-26T10-00-00-000Z_investigation-1.jsonl' --session-id task-2 `,
    );
  });

  it.each([
    [
      "was made by another pi version",
      { piPackage: OTHER_PI_PACKAGE, template: TEMPLATE },
    ],
    [
      "was recorded before snapshots tracked their pi version",
      { template: TEMPLATE },
    ],
    [
      "was made on another build of the template",
      { piPackage: PI_PACKAGE, template: OTHER_TEMPLATE },
    ],
  ])(
    "starts a conversation of its own, on the template, when the snapshot %s",
    async (_made, snapshot) => {
      useE2b(["investigation-1"]);
      await snapshotMadeWith(snapshot);

      const { continuesEarlierSession, forksSession, pi } =
        await runTask(SESSION);

      expect(bootedFrom()).toEqual([TEMPLATE_BUILD]);
      expect(continuesEarlierSession).toBe(false);
      expect(forksSession).toBe(false);

      expect(pi).toContain(
        `--session-dir ${SESSIONS_DIRECTORY} --session-id task-2 `,
      );

      expect(pi).not.toContain("--fork");
    },
  );

  it("replaces the other pi version's snapshot with its own, which the next task continues from", async () => {
    useE2b(["investigation-1"]);
    await snapshotMadeWith({ piPackage: OTHER_PI_PACKAGE, template: TEMPLATE });

    await runTask(SESSION);

    expect(await RepoSnapshotModel.find({}).lean()).toEqual([
      expect.objectContaining({
        snapshotId: "snapshot-1",
        piPackage: PI_PACKAGE,
        template: TEMPLATE,
      }),
    ]);

    expect(Sandbox.deleteSnapshot).toHaveBeenCalledExactlyOnceWith(SNAPSHOT_ID);
  });
});

describe("A round of review feedback on a watch that has a conversation", () => {
  const SESSION = { id: "reviews-schedule-1", forkFrom: "task-that-opened-it" };

  it("continues it from a snapshot made by this pi version", async () => {
    useE2b(["reviews-schedule-1", "task-that-opened-it"]);
    await snapshotMadeWith({ piPackage: PI_PACKAGE, template: TEMPLATE });

    const { forksSession, pi } = await runTask(SESSION);

    expect(bootedFrom()).toEqual([SNAPSHOT_ID]);
    expect(forksSession).toBe(false);

    expect(pi).toContain(
      `--session-dir ${SESSIONS_DIRECTORY} --session-id reviews-schedule-1 `,
    );
  });

  it("starts from its feedback alone, forking nothing, once the snapshot was made by another pi version", async () => {
    useE2b(["reviews-schedule-1", "task-that-opened-it"]);
    await snapshotMadeWith({ piPackage: OTHER_PI_PACKAGE, template: TEMPLATE });

    const { continuesEarlierSession, forksSession, pi } =
      await runTask(SESSION);

    expect(bootedFrom()).toEqual([TEMPLATE_BUILD]);
    expect(continuesEarlierSession).toBe(false);
    expect(forksSession).toBe(false);

    expect(pi).toContain(
      `--session-dir ${SESSIONS_DIRECTORY} --session-id reviews-schedule-1 `,
    );

    expect(pi).not.toContain("--fork");
  });
});

describe("A task waiting on an answer or on CI that moves to a session running another pi version", () => {
  const SESSION = { id: "task-2", forkFrom: undefined };

  it("goes on in its sandbox, and its conversation, while the template is the build it booted on", async () => {
    useE2b(["task-2"]);
    await checkpointOn(TEMPLATE);

    const { resumption, pi } = await runTask(SESSION, true);

    expect(Sandbox.connect).toHaveBeenCalledExactlyOnceWith(
      RUNNING_SANDBOX_ID,
      expect.anything(),
    );

    expect(Sandbox.kill).not.toHaveBeenCalled();
    expect(bootedFrom()).toEqual([]);
    expect(resumption.reconnected).toBe(true);

    expect(pi).toContain(
      `--session-dir ${SESSIONS_DIRECTORY} --session-id task-2 `,
    );
  });

  it.each([
    [
      "another build of the template, which every pi version has its own of",
      OTHER_TEMPLATE,
    ],
    ["a sandbox recorded before checkpoints tracked their template", undefined],
  ])(
    "kills its sandbox and starts over on the template when it booted on %s",
    async (_build, template) => {
      useE2b(["task-2"]);
      await checkpointOn(template);

      await snapshotMadeWith({
        piPackage: OTHER_PI_PACKAGE,
        template: OTHER_TEMPLATE,
      });

      const { resumption, continuesEarlierSession, pi } = await runTask(
        SESSION,
        true,
      );

      expect(Sandbox.kill).toHaveBeenCalledExactlyOnceWith(RUNNING_SANDBOX_ID);
      expect(Sandbox.connect).not.toHaveBeenCalled();
      expect(bootedFrom()).toEqual([TEMPLATE_BUILD]);
      expect(resumption.reconnected).toBe(false);
      expect(continuesEarlierSession).toBe(false);

      expect(pi).toContain(
        `--session-dir ${SESSIONS_DIRECTORY} --session-id task-2 `,
      );

      expect(pi).not.toContain("--fork");
    },
  );
});
