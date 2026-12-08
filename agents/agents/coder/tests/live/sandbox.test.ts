import { WorkspaceCommands } from "@agentjam/lib-harness";
import type { RemoteFile } from "@agentjam/sdk";
import { Sandbox } from "e2b";
import { afterAll, describe, expect, it } from "vitest";
import {
  REPO_DIRECTORY,
  TRANSFER_DIRECTORY,
} from "../../src/sandbox/constants.js";
import { CodingSandbox } from "../../src/sandbox/services.js";
import {
  ATTACHMENTS_DIRECTORY,
  TASK_DIRECTORY,
} from "../../src/task/constants.js";
import {
  bootCheckedOut,
  cleanUpLiveRun,
  constructFollowUpOptions,
  constructLiveOptions,
  constructLiveTask,
  getCheckedOutBranch,
  isPresent,
  recordSnapshot,
  runIn,
} from "./utils.js";

const CHECKOUT_FILES = ["committed.txt", "staged.txt", "untracked.txt"];

const constructRemoteFile = (name: string, text: string, size = text.length) =>
  ({
    id: name,
    type: "file",
    name,
    size,
    stream: () => new Blob([text]).stream(),
  }) as unknown as RemoteFile;

const holdsCheckout = async (sandbox: CodingSandbox) => {
  const present = await Promise.all(
    CHECKOUT_FILES.map((file) =>
      isPresent(sandbox, `${REPO_DIRECTORY}/${file}`),
    ),
  );

  return present.every(Boolean);
};

afterAll(async () => {
  await cleanUpLiveRun();
});

describe("A coder sandbox's warm snapshot", () => {
  it("leaves out the checkout it sets aside, which comes back whole, and a sandbox booted from it falls back to the template once it's gone", async () => {
    const options = constructLiveOptions("snapshot");
    const sandbox = await bootCheckedOut(options);

    const snapshotId = recordSnapshot(
      await sandbox.snapshot({ keepsCheckout: true }),
    );

    expect(await getCheckedOutBranch(sandbox)).toBe(options.branch);
    expect(await holdsCheckout(sandbox)).toBe(true);
    expect(await isPresent(sandbox, `${TASK_DIRECTORY}/request.md`)).toBe(true);
    expect(await isPresent(sandbox, TRANSFER_DIRECTORY)).toBe(true);

    const warm = await CodingSandbox.boot(
      constructLiveOptions("snapshot-warm", { snapshotId }),
    );

    expect(warm.fromSnapshot).toBe(true);

    expect(
      await runIn(warm, `git -C ${REPO_DIRECTORY} log -1 --format=%s`),
    ).toBe("base");

    expect(
      await runIn(
        warm,
        `git -C ${REPO_DIRECTORY} branch --list '${options.branch}'`,
      ),
    ).toBe("");

    expect(await isPresent(warm, `${REPO_DIRECTORY}/untracked.txt`)).toBe(
      false,
    );

    expect(await isPresent(warm, TASK_DIRECTORY)).toBe(false);
    expect(await isPresent(warm, TRANSFER_DIRECTORY)).toBe(false);

    await WorkspaceCommands.killById(warm.checkpoint.sandboxId);
    await Sandbox.deleteSnapshot(snapshotId);

    const cold = await CodingSandbox.boot(
      constructLiveOptions("snapshot-cold", { snapshotId }),
    );

    expect(cold.fromSnapshot).toBe(false);
  });
});

describe("A kept coder sandbox", () => {
  it("is taken over by a follow-up after its warm snapshot, which carries the checkout onto its own branch", async () => {
    const options = constructLiveOptions("keep");
    const first = await bootCheckedOut(options);

    recordSnapshot(await first.snapshot({ keepsCheckout: true }));

    expect(await first.keep(constructLiveTask(options))).toBe(true);

    const followUp = constructFollowUpOptions(options, 2);
    const second = await CodingSandbox.adopt(options.taskId, followUp);

    expect(second?.checkpoint.sandboxId).toBe(first.checkpoint.sandboxId);
    expect(await getCheckedOutBranch(second!)).toBe(followUp.branch);
    expect(await holdsCheckout(second!)).toBe(true);
  });

  it("is refused by a follow-up that would move a person's branch, and kept for one that continues it", async () => {
    const options = constructLiveOptions("person", { rewritable: false });
    const first = await bootCheckedOut(options);

    expect(await first.keep(constructLiveTask(options))).toBe(true);

    const moving = constructFollowUpOptions(options, 2);

    const continuing = constructFollowUpOptions(options, 3, {
      branch: options.branch,
      target: {
        kind: "existing",
        pullRequest: {
          number: 7,
          url: "https://github.com/agentjam-live/sandbox/pull/7",
          headBranch: options.branch,
          baseBranch: options.baseBranch,
        },
      },
    });

    expect(await CodingSandbox.adopt(options.taskId, moving)).toBeUndefined();

    const adopted = await CodingSandbox.adopt(options.taskId, continuing);

    expect(adopted?.checkpoint.sandboxId).toBe(first.checkpoint.sandboxId);
    expect(await getCheckedOutBranch(adopted!)).toBe(options.branch);
  });

  it("goes to exactly one of two follow-ups racing for it", async () => {
    const options = constructLiveOptions("race");
    const first = await bootCheckedOut(options);

    expect(await first.keep(constructLiveTask(options))).toBe(true);

    const adopted = await Promise.all([
      CodingSandbox.adopt(options.taskId, constructFollowUpOptions(options, 2)),
      CodingSandbox.adopt(options.taskId, constructFollowUpOptions(options, 3)),
    ]);

    expect(adopted.filter((sandbox) => sandbox !== undefined)).toHaveLength(1);
  });

  it("is never taken over for another repository or another model provider's network", async () => {
    const options = constructLiveOptions("tags");
    const first = await bootCheckedOut(options);

    expect(await first.keep(constructLiveTask(options))).toBe(true);

    const otherRepository = constructFollowUpOptions(options, 2, {
      repository: "agentjam-live/other",
    });

    const otherNetwork = constructFollowUpOptions(options, 3, {
      model: "gpt-6-luna",
    });

    expect(
      await CodingSandbox.adopt(options.taskId, otherRepository),
    ).toBeUndefined();

    expect(
      await CodingSandbox.adopt(options.taskId, otherNetwork),
    ).toBeUndefined();
  });

  it("isn't kept for a scheduled run, which shuts it down", async () => {
    const options = constructLiveOptions("scheduled");
    const sandbox = await bootCheckedOut(options);

    expect(await sandbox.keep(constructLiveTask(options, "schedule-1"))).toBe(
      false,
    );

    await expect(
      WorkspaceCommands.connect(sandbox.checkpoint.sandboxId, 60_000),
    ).resolves.toBeUndefined();
  });
});

describe("Reconnecting to a coder sandbox", () => {
  it("finds the running sandbox from its checkpoint with its checkout, and kills one booted on another template", async () => {
    const options = constructLiveOptions("reconnect");
    const sandbox = await bootCheckedOut(options);
    const { checkpoint } = sandbox;

    const again = await CodingSandbox.reconnect(checkpoint, options);

    expect(again?.checkpoint.sandboxId).toBe(checkpoint.sandboxId);
    expect(await again!.headSha()).toBe(checkpoint.checkoutSha);
    expect(await holdsCheckout(again!)).toBe(true);

    await expect(
      CodingSandbox.reconnect({ ...checkpoint, template: "stale" }, options),
    ).resolves.toBeUndefined();

    await expect(
      WorkspaceCommands.connect(checkpoint.sandboxId, 60_000),
    ).resolves.toBeUndefined();
  });
});

describe("A coder sandbox's uploads", () => {
  it("copies the files sent with a task into attachments/, and leaves out one too large with why", async () => {
    const sandbox = await bootCheckedOut(constructLiveOptions("uploads"));

    const { taken, skipped } = await sandbox.upload(
      [
        constructRemoteFile("notes.md", "Keep codes padded"),
        constructRemoteFile("recording.mov", "frames", 150 * 1024 * 1024),
      ],
      ATTACHMENTS_DIRECTORY,
      new AbortController().signal,
    );

    expect(taken.map(({ path }) => path)).toEqual([
      `${ATTACHMENTS_DIRECTORY}/notes.md`,
    ]);

    expect(await runIn(sandbox, `cat ${ATTACHMENTS_DIRECTORY}/notes.md`)).toBe(
      "Keep codes padded",
    );

    expect(skipped).toEqual([
      {
        name: "recording.mov",
        problem: expect.stringContaining("100 MB each"),
      },
    ]);
  });
});
