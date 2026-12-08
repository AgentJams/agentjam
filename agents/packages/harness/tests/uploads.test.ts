import {
  accept,
  attachment,
  create,
  MemoryRelay,
  type RemoteFile,
} from "@agentjam/sdk";
import { Template } from "e2b";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UPLOAD_LIMITS,
  LARGE_UPLOAD_LIMITS,
  UPLOADS_COPY_NOTE,
} from "../src/uploads/constants.js";
import { UploadServices } from "../src/uploads/services.js";
import type { UploadTarget } from "../src/uploads/types.js";
import {
  keptSandboxText,
  uploadLimitsText,
  uploadName,
  uploadNames,
  uploadsNote,
} from "../src/uploads/utils.js";
import { WorkspaceCommands } from "../src/workspace/commands.js";
import { Workbench } from "../src/workspace/services.js";
import { fakeE2bSandbox, LAYOUT } from "./fakes.js";

const MEGABYTE = 1024 * 1024;

const CHUNK = new Uint8Array(MEGABYTE);

const fileOf = (
  name: string,
  megabytes: number,
  declared: number | undefined = megabytes * MEGABYTE,
) => {
  // WARNING: a file of many megabytes is streamed as one megabyte over and over, so no test holds a
  // large file of its own, and `declared` is what the sender says its size is, true or not.
  const stream = vi.fn(
    () =>
      new ReadableStream<Uint8Array>({
        pull: (controller) =>
          megabytes-- > 0 ? controller.enqueue(CHUNK) : controller.close(),
      }),
  );

  return {
    id: name,
    name,
    ...(declared === undefined ? {} : { size: declared }),
    stream,
  } as unknown as RemoteFile & { stream: typeof stream };
};

const textFile = (name: string, text: string) =>
  ({
    id: name,
    name,
    size: text.length,
    stream: () => new Blob([text]).stream(),
  }) as unknown as RemoteFile;

const memoryTarget = () => {
  const files = new Map<string, Uint8Array>();

  const target: UploadTarget = {
    write: async (path, data) => {
      files.set(path, new Uint8Array(await new Response(data).arrayBuffer()));
    },
    size: async (path) => files.get(path)?.length,
    remove: async (path) => {
      files.delete(path);
    },
  };

  return { files, target };
};

const copy = (
  files: RemoteFile[],
  target: UploadTarget,
  signal = new AbortController().signal,
) => UploadServices.copy(files, target, { directory: LAYOUT.uploads, signal });

describe("copying files into a sandbox", () => {
  it("copies each file into the directory, and notes them for the model", async () => {
    const { files, target } = memoryTarget();

    const uploads = await copy(
      [textFile("sales.csv", "a,b\n1,2\n"), textFile("notes.pdf", "%PDF-1.7")],
      target,
    );

    expect(uploads).toEqual({
      taken: [
        { name: "sales.csv", path: `${LAYOUT.uploads}/sales.csv`, bytes: 8 },
        { name: "notes.pdf", path: `${LAYOUT.uploads}/notes.pdf`, bytes: 8 },
      ],
      skipped: [],
    });

    expect(
      new TextDecoder().decode(files.get(`${LAYOUT.uploads}/sales.csv`)),
    ).toBe("a,b\n1,2\n");

    expect(uploadsNote(uploads, LAYOUT.project)).toBe(
      [
        "- ../uploads/sales.csv (1 KB)",
        "- ../uploads/notes.pdf (1 KB)",
        "",
        UPLOADS_COPY_NOTE,
      ].join("\n"),
    );
  });

  it("leaves out a file that says it is too large, without downloading it", async () => {
    const { files, target } = memoryTarget();
    const large = fileOf("large.csv", 1, DEFAULT_UPLOAD_LIMITS.fileBytes + 1);
    const { taken, skipped } = await copy([large], target);

    expect(taken).toEqual([]);

    expect(skipped).toMatchObject([
      {
        name: "large.csv",
        problem: expect.stringContaining(
          "It is larger than the 20 MB there is room for",
        ),
      },
    ]);

    expect(large.stream).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
  });

  it("counts a file's bytes as they arrive, whatever size it declared, and removes what it wrote of one too large", async () => {
    const { files, target } = memoryTarget();

    const { taken, skipped } = await copy(
      [fileOf("lying.csv", 21, 10), fileOf("silent.csv", 21, undefined)],
      target,
    );

    expect(taken).toEqual([]);

    expect(skipped).toMatchObject([
      { name: "lying.csv", problem: expect.stringContaining("20 MB") },
      { name: "silent.csv", problem: expect.stringContaining("20 MB") },
    ]);

    expect(files.size).toBe(0);
  });

  it("takes files only while they fit together", async () => {
    const { target } = memoryTarget();

    const { taken, skipped } = await copy(
      [
        fileOf("a.csv", 19),
        fileOf("b.csv", 19),
        fileOf("c.csv", 19),
        textFile("d.csv", "a,b\n"),
      ],
      target,
    );

    expect(taken.map(({ name }) => name)).toEqual(["a.csv", "b.csv", "d.csv"]);

    expect(skipped).toMatchObject([
      {
        name: "c.csv",
        problem: expect.stringContaining(
          "It is larger than the 12 MB there is room for",
        ),
      },
    ]);
  });

  it("takes no more files than the limits allow, and none that is empty or can't be downloaded", async () => {
    const { target } = memoryTarget();

    const many = Array.from(
      { length: DEFAULT_UPLOAD_LIMITS.files + 1 },
      (_, index) => textFile(`file-${index}.csv`, "a,b\n"),
    );

    const broken = {
      id: "gone",
      name: "gone.csv",
      stream: () => {
        throw new Error("The relay kept no copy of file gone.csv to download");
      },
    } as unknown as RemoteFile;

    const { taken, skipped } = await copy(
      [textFile("empty.csv", ""), broken, ...many],
      target,
    );

    expect(taken).toHaveLength(DEFAULT_UPLOAD_LIMITS.files);

    expect(skipped).toEqual([
      { name: "empty.csv", problem: "It is empty." },
      {
        name: "gone.csv",
        problem: "The relay kept no copy of file gone.csv to download",
      },
      {
        name: `file-${DEFAULT_UPLOAD_LIMITS.files}.csv`,
        problem: `Only the first ${DEFAULT_UPLOAD_LIMITS.files} attached files are taken.`,
      },
    ]);
  });

  it("takes a file already there at the same size without downloading it, and replaces one of another size", async () => {
    const { files, target } = memoryTarget();
    const present = fileOf("present.csv", 1);
    const changed = textFile("changed.csv", "new");

    files.set(`${LAYOUT.uploads}/present.csv`, CHUNK);
    files.set(`${LAYOUT.uploads}/changed.csv`, new Uint8Array(10));

    const { taken } = await copy([present, changed], target);

    expect(taken.map(({ bytes }) => bytes)).toEqual([MEGABYTE, 3]);
    expect(present.stream).not.toHaveBeenCalled();

    expect(
      new TextDecoder().decode(files.get(`${LAYOUT.uploads}/changed.csv`)),
    ).toBe("new");
  });

  it("names a file so that it stays in the directory and replaces no other", async () => {
    const { files, target } = memoryTarget();

    const { taken } = await copy(
      [
        textFile("../../etc/passwd", "x"),
        textFile("C:\\Users\\me\\Q3 sales (final).csv", "x"),
        textFile(".env", "x"),
        textFile("env", "x"),
      ],
      target,
    );

    expect(taken.map(({ name }) => name)).toEqual([
      "passwd",
      "Q3_sales_final_.csv",
      "env",
      "env-2",
    ]);

    expect(
      [...files.keys()].every((path) => path.startsWith(`${LAYOUT.uploads}/`)),
    ).toBe(true);

    expect(uploadName("data.csv", ["data.csv", "data-2.csv"])).toBe(
      "data-3.csv",
    );

    expect(uploadName("///", [])).toBe("file");
  });

  it("names each file by its place in the list, so a file left out keeps its name and the rest keep theirs", async () => {
    const { target } = memoryTarget();
    const files = [fileOf("data.csv", 30), textFile("data.csv", "a,b\n")];

    const { taken, skipped } = await copy(files, target);

    expect(skipped.map(({ name }) => name)).toEqual(["data.csv"]);
    expect(taken.map(({ name }) => name)).toEqual(["data-2.csv"]);
    expect(uploadNames(files)).toEqual(["data.csv", "data-2.csv"]);
  });

  it("stops copying once the task is canceled", async () => {
    const { files, target } = memoryTarget();
    const controller = new AbortController();

    controller.abort(new Error("Canceled"));

    await expect(
      copy([textFile("sales.csv", "a,b\n")], target, controller.signal),
    ).rejects.toThrow("Canceled");

    expect(files.size).toBe(0);
  });

  it("writes into the workbench's uploads directory, or the one it's told", async () => {
    const workbench = new Workbench({
      template: {
        name: "agentjam-test",
        definition: Template().fromImage("ubuntu:24.04"),
        cpuCount: 2,
        memoryMB: 2048,
        directory: tmpdir(),
      },
      layout: LAYOUT,
      envs: {},
      timeoutMs: 60_000,
      maxDeliveryBytes: 1000,
    });

    const workspace = {
      sandbox: fakeE2bSandbox(),
      runningSince: Date.now(),
      billedSeconds: 0,
    };

    const write = vi
      .spyOn(WorkspaceCommands, "write")
      .mockImplementation(async (_sandbox, [file]) => {
        await new Response(file!.data as ReadableStream).arrayBuffer();
      });

    vi.spyOn(WorkspaceCommands, "size").mockRejectedValue(new Error("None"));
    const signal = new AbortController().signal;

    await workbench.upload(workspace, [textFile("a.csv", "x")], { signal });

    await workbench.upload(workspace, [textFile("b.csv", "x")], {
      directory: `${LAYOUT.project}/reference`,
      signal,
    });

    expect(write.mock.calls.map(([, [file]]) => file!.path)).toEqual([
      `${LAYOUT.uploads}/a.csv`,
      `${LAYOUT.project}/reference/b.csv`,
    ]);
  });
});

describe("the files of a chain of follow-ups", () => {
  it("are the task's own, then each earlier task's, newest first, with the newest of each name", async () => {
    const relay = new MemoryRelay();
    const contents: string[][] = [];

    const agentHandle = await create({
      name: "uploader",
      network: relay,
      description: "Reads the files it's sent",
      skills: [{ name: "Read", description: "Reads the files it's sent" }],
    });

    const agent = await agentHandle.connect({
      onProposal: () => accept(),
      onTask: async (task) => {
        const files = await UploadServices.chainFiles(task, agent);

        contents.push(
          await Promise.all(
            files.map(
              async (file) =>
                `${file.name}=${await new Response(file.stream()).text()}`,
            ),
          ),
        );

        return "read";
      },
    });

    const requester = await (
      await create({ name: "requester", network: relay, description: "Asks" })
    ).connect({});

    const propose = async (
      text: string,
      files: Record<string, string>,
      follows?: string,
    ) => {
      const task = await requester.propose("uploader", text, {
        skill: "Read",
        attachments: Object.entries(files).map(([name, content]) =>
          attachment(content, { name }),
        ),
        ...(follows === undefined ? {} : { follows }),
      });

      await task.result();

      return task.id;
    };

    const first = await propose("First", { "a.csv": "old", "b.csv": "kept" });
    const second = await propose("Second", { "a.csv": "new" }, first);
    await propose("Third", { "c.csv": "own" }, second);

    expect(contents[2]).toEqual(["c.csv=own", "a.csv=new", "b.csv=kept"]);

    await Promise.all([agent.close(), requester.close()]);
  });
});

describe("describing attached files to a requester", () => {
  it("states the limits in sizes a person reads", () => {
    expect(uploadLimitsText(DEFAULT_UPLOAD_LIMITS)).toBe(
      "up to 10 files, at most 20 MB each and 50 MB together",
    );

    expect(uploadLimitsText(LARGE_UPLOAD_LIMITS)).toBe(
      "up to 25 files, at most 100 MB each and 500 MB together",
    );
  });

  it("says how long a one-off task's sandbox is kept, and which follow-up goes on in it", () => {
    expect(keptSandboxText()).toBe(
      "A one-off task's sandbox is kept for 7 days after it ends, however it ended, and the first " +
        "follow-up of it goes on there, with everything the task left.",
    );

    expect(keptSandboxText(" on the same repository")).toContain(
      "the first follow-up of it on the same repository goes on there",
    );
  });
});
