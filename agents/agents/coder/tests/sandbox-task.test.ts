import type { IncomingTask, RemoteFile } from "@agentjam/sdk";
import type * as E2b from "e2b";
import { CommandExitError, Sandbox } from "e2b";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SKILLS_DIRECTORY, SYSTEM_PROMPT_PATH } from "../src/pi/constants.js";
import { OUTPUTS_DIRECTORY } from "../src/sandbox/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import type { SandboxFile } from "../src/sandbox/types.js";
import {
  ATTACHMENTS_DIRECTORY,
  TASK_DIRECTORY,
  TASK_INFO_FILE_PATH,
} from "../src/task/constants.js";
import {
  BOOT_OPTIONS,
  fakeRemote,
  remoteCommands,
  type FakeRemote,
} from "./fakes.js";
import { HAS_GNU_FIND } from "./scripts.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return { ...actual, Sandbox: { create: vi.fn() } };
});

const boot = async (remote: FakeRemote) => {
  vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

  return CodingSandbox.boot(BOOT_OPTIONS);
};

const remoteFile = (name: string, size: number) =>
  ({
    name,
    size,
    stream: () => new Blob(["notes"]).stream(),
  }) as unknown as RemoteFile;

const writtenFiles = (remote: FakeRemote) =>
  remote.files.write.mock.calls.flatMap(([files]) => files as SandboxFile[]);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("CodingSandbox's task directory", () => {
  it("is emptied at checkout, then holds task.json naming the checkout's branches and base commit", async () => {
    const remote = fakeRemote((command) =>
      command.includes("rev-parse 'origin/main'")
        ? { stdout: "base123\n" }
        : undefined,
    );

    const sandbox = await boot(remote);

    await sandbox.checkout("ghu_token");

    const reset = `rm -rf ${TASK_DIRECTORY} ${SKILLS_DIRECTORY} && mkdir -p ${TASK_DIRECTORY}`;
    const files = writtenFiles(remote);
    const info = files.find((file) => file.path === TASK_INFO_FILE_PATH);

    expect(remoteCommands(remote)).toContain(reset);

    expect(JSON.parse(info?.data as string)).toEqual({
      job: "pullRequest",
      repository: "acme/widgets",
      branch: "agentjam/12345678",
      baseBranch: "main",
      baseSha: "base123",
    });

    const systemPrompt = files.find((file) => file.path === SYSTEM_PROMPT_PATH);

    expect(systemPrompt?.data).toContain(
      `Anything you write to ${OUTPUTS_DIRECTORY}/ is delivered`,
    );
  });

  it("is removed with the outputs directory before the sandbox is snapshotted", async () => {
    const remote = fakeRemote();
    const sandbox = await boot(remote);

    await sandbox.snapshot({ keepsCheckout: false });

    const removal = remoteCommands(remote).findIndex(
      (command) =>
        command.startsWith("rm -rf") &&
        command.includes(` ${TASK_DIRECTORY} `) &&
        command.includes(` ${OUTPUTS_DIRECTORY} `),
    );

    expect(removal).toBeGreaterThan(-1);
    expect(remote.createSnapshot).toHaveBeenCalledOnce();

    expect(remote.commands.run.mock.invocationCallOrder[removal]).toBeLessThan(
      remote.createSnapshot.mock.invocationCallOrder[0]!,
    );
  });

  it("deletes the task's branch and every split branch before the sandbox is snapshotted", async () => {
    const remote = fakeRemote((command) =>
      command.includes("for-each-ref")
        ? { stdout: "agentjam/12345678-refactor\n" }
        : undefined,
    );

    const sandbox = await boot(remote);

    await sandbox.snapshot({ keepsCheckout: false });

    expect(remoteCommands(remote)).toContainEqual(
      expect.stringContaining(
        "branch --quiet -D 'agentjam/12345678' 'agentjam/12345678-refactor'",
      ),
    );
  });

  it("sets a kept checkout aside on a tmpfs while the snapshot is taken, then puts it back", async () => {
    const remote = fakeRemote((command) => {
      if (command.includes("%(objectname)")) {
        return {
          stdout:
            "refs/heads/agentjam/12345678 abc123\nrefs/heads/agentjam/12345678-refactor def456\n",
        };
      }

      return command.includes("stash create")
        ? { stdout: "stash123\n" }
        : undefined;
    });

    const sandbox = await boot(remote);

    await expect(sandbox.snapshot({ keepsCheckout: true })).resolves.toBe(
      "snapshot-1",
    );

    const commands = remoteCommands(remote);
    const snapshotAt = remote.createSnapshot.mock.invocationCallOrder[0]!;

    const ranAt = (fragment: string) =>
      remote.commands.run.mock.invocationCallOrder[
        commands.findIndex((command) => command.includes(fragment))
      ]!;

    expect(ranAt("add --all")).toBeLessThan(ranAt("stash create"));
    expect(ranAt("mount -t tmpfs")).toBeLessThan(snapshotAt);
    expect(ranAt(`cp -a ${TASK_DIRECTORY}`)).toBeLessThan(snapshotAt);

    expect(
      commands.filter((command) => command.includes("update-ref")),
    ).toEqual([
      "git update-ref 'refs/heads/agentjam/12345678' 'abc123'",
      "git update-ref 'refs/heads/agentjam/12345678-refactor' 'def456'",
    ]);

    const putBack = [
      "update-ref",
      "checkout --quiet --force 'agentjam/12345678'",
      "stash apply --quiet --index stash123",
      "reset --quiet",
      "umount",
    ];

    expect(putBack.map(ranAt).every((at) => at > snapshotAt)).toBe(true);

    expect(
      remote.commands.run.mock.calls
        .filter(
          ([command]) =>
            command.includes("tmpfs") || command.includes("umount"),
        )
        .map(([, options]) => options),
    ).toEqual([
      expect.objectContaining({ user: "root" }),
      expect.objectContaining({ user: "root" }),
    ]);
  });

  it("closes rather than keeps a sandbox whose checkout couldn't be put back after the snapshot", async () => {
    const remote = fakeRemote();
    const run = remote.commands.run.getMockImplementation()!;
    const incrementCost = vi.fn();
    const task = { id: "task-1", incrementCost } as unknown as IncomingTask;

    vi.spyOn(console, "warn").mockImplementation(() => {});

    remote.commands.run.mockImplementation(async (command, options) => {
      if (command.includes("umount")) throw new Error("target is busy");

      return run(command, options);
    });

    const sandbox = await boot(remote);

    await expect(sandbox.snapshot({ keepsCheckout: true })).resolves.toBe(
      "snapshot-1",
    );

    await expect(sandbox.keep(task)).resolves.toBe(false);

    expect(remote.kill).toHaveBeenCalled();
    expect(incrementCost).toHaveBeenCalledWith(expect.any(Number));
  });

  it("leaves a checkout that isn't kept out of the snapshot without setting it aside", async () => {
    const remote = fakeRemote();
    const sandbox = await boot(remote);

    await sandbox.snapshot({ keepsCheckout: false });

    expect(remoteCommands(remote)).not.toContainEqual(
      expect.stringContaining("tmpfs"),
    );
  });

  it("copies files sent with a task within the large upload limits, numbering repeated names and leaving out one too large", async () => {
    const remote = fakeRemote();
    const sandbox = await boot(remote);

    remote.files.write.mockImplementation(async (files) => {
      for (const { data } of files as SandboxFile[]) {
        await new Response(data as ReadableStream).arrayBuffer();
      }

      return [];
    });

    const uploads = await sandbox.upload(
      [
        remoteFile("design.md", 5),
        remoteFile("recording.mov", 150 * 1024 * 1024),
        remoteFile("capture.mp4", 60 * 1024 * 1024),
        remoteFile("design.md", 5),
      ],
      ATTACHMENTS_DIRECTORY,
      new AbortController().signal,
    );

    expect(uploads.taken.map((upload) => upload.path)).toEqual([
      `${ATTACHMENTS_DIRECTORY}/design.md`,
      `${ATTACHMENTS_DIRECTORY}/capture.mp4`,
      `${ATTACHMENTS_DIRECTORY}/design-2.md`,
    ]);

    expect(uploads.skipped).toEqual([
      {
        name: "recording.mov",
        problem: expect.stringContaining("100 MB each and 500 MB together"),
      },
    ]);
  });

  it("replaces a directory with new files", async () => {
    const remote = fakeRemote();
    const sandbox = await boot(remote);
    const files = [{ path: `${TASK_DIRECTORY}/ci/test.log`, data: "FAIL" }];

    remote.files.write.mockClear();
    await sandbox.replaceDirectory(`${TASK_DIRECTORY}/ci`, files);

    expect(remoteCommands(remote)).toEqual([
      `rm -rf '${TASK_DIRECTORY}/ci' && mkdir -p '${TASK_DIRECTORY}/ci'`,
    ]);

    expect(remote.files.write).toHaveBeenCalledExactlyOnceWith(files);
  });

  it("unpacks an archive with Python's zipfile, and says when it couldn't", async () => {
    const remote = fakeRemote();
    const sandbox = await boot(remote);
    const archive = `${TASK_DIRECTORY}/attachments/evidence.zip`;
    const directory = `${TASK_DIRECTORY}/evidence`;

    await expect(sandbox.unpack(archive, directory)).resolves.toBe(true);

    expect(remoteCommands(remote)).toEqual([
      `mkdir -p '${directory}' && python3 -m zipfile -e '${archive}' '${directory}'`,
    ]);

    remote.commands.run.mockRejectedValue(
      new CommandExitError({
        exitCode: 1,
        stdout: "",
        stderr: "File is not a zip file",
      }),
    );

    await expect(sandbox.unpack(archive, directory)).resolves.toBe(false);
  });

  it.skipIf(!HAS_GNU_FIND)(
    "lists a directory's regular files with their sizes, and neither its links nor its subdirectories",
    async () => {
      const directory = mkdtempSync(path.join(tmpdir(), "coder-shots-"));

      writeFileSync(path.join(directory, "home-after.png"), "12345");
      writeFileSync(path.join(directory, "it's odd.png"), "");
      mkdirSync(path.join(directory, "nested.png"));
      symlinkSync("/etc/hostname", path.join(directory, "link.png"));

      const remote = fakeRemote((command) => ({
        stdout: spawnSync("sh", ["-c", command], { encoding: "utf8" }).stdout,
      }));

      const sandbox = await boot(remote);
      const files = await sandbox.listFiles(directory);

      expect(files.toSorted((one, other) => one.bytes - other.bytes)).toEqual([
        { name: "it's odd.png", bytes: 0 },
        { name: "home-after.png", bytes: 5 },
      ]);

      await expect(
        sandbox.listFiles(path.join(directory, "missing")),
      ).resolves.toEqual([]);
    },
  );

  it("reads a file's bytes, and stops reading one that is over the limit", async () => {
    const remote = fakeRemote();
    const sandbox = await boot(remote);
    let pulled = 0;

    const streamOf = (chunks: number) =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;

          if (pulled > chunks) {
            controller.close();
          } else {
            controller.enqueue(new Uint8Array(4).fill(pulled));
          }
        },
      }) as unknown as string;

    remote.files.read.mockImplementation(async () => streamOf(2));

    await expect(
      sandbox.readBytes(`${TASK_DIRECTORY}/shots/home.png`, 8),
    ).resolves.toEqual(Buffer.from([1, 1, 1, 1, 2, 2, 2, 2]));

    expect(remote.files.read).toHaveBeenCalledWith(
      `${TASK_DIRECTORY}/shots/home.png`,
      { format: "stream" },
    );

    pulled = 0;
    remote.files.read.mockImplementation(async () => streamOf(1000));

    await expect(
      sandbox.readBytes(`${TASK_DIRECTORY}/shots/home.png`, 8),
    ).resolves.toBeUndefined();

    expect(pulled).toBeLessThan(10);

    remote.files.read.mockRejectedValue(new Error("No such file"));

    await expect(
      sandbox.readBytes(`${TASK_DIRECTORY}/shots/home.png`, 8),
    ).resolves.toBeUndefined();
  });

  it("streams a file only once it's read, and never past the limit", async () => {
    const remote = fakeRemote();
    const sandbox = await boot(remote);
    let pulled = 0;

    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(4).fill(pulled));
      },
    }) as unknown as string;

    remote.files.read.mockResolvedValue(endless);

    const stream = sandbox.readStream(`${TASK_DIRECTORY}/recordings/a.webm`, 6);

    expect(remote.files.read).not.toHaveBeenCalled();

    const chunks = await Array.fromAsync(stream);

    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 1, 1, 1, 2, 2]));
    expect(pulled).toBeLessThan(10);

    expect(remote.files.read).toHaveBeenCalledExactlyOnceWith(
      `${TASK_DIRECTORY}/recordings/a.webm`,
      { format: "stream" },
    );
  });
});
