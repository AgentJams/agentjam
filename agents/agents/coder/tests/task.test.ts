import {
  artifact,
  attachment,
  create,
  MemoryRelay,
  type Agent,
  type IncomingTask,
  type TaskOutput,
  type TaskRecap,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingSandbox } from "../src/sandbox/services.js";
import type { SandboxFile } from "../src/sandbox/types.js";
import {
  ATTACHMENTS_DIRECTORY,
  CI_DIRECTORY,
  CI_FAILURES_FILE_PATH,
  EVIDENCE_DIRECTORY,
  LEDGER_FILE_PATH,
  MAX_RECORDING_BYTES,
  MAX_RECORDINGS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOTS,
  PNG_SIGNATURE,
  PREVIOUS_DIRECTORY,
  RECORDINGS_DIRECTORY,
  REQUEST_FILE_PATH,
  REVIEW_DIRECTORY,
  REVIEW_THREADS_FILE_PATH,
  SHOTS_DIRECTORY,
  WEBM_SIGNATURE,
} from "../src/task/constants.js";
import { TaskServices } from "../src/task/services.js";
import { fileSlug, openWebm } from "../src/task/utils.js";
import { fakeSandbox } from "./fakes.js";

let network: MemoryRelay;
let requester: Agent;
let worker: Agent;
let received: IncomingTask[];
let delivering: TaskOutput;

const receive = async (
  text: string,
  attachments: Parameters<typeof attachment>[] = [],
) => {
  const task = await requester.propose("worker", text, {
    attachments: attachments.map(([data, options]) =>
      attachment(data, options),
    ),
  });

  await task.result();

  return received.at(-1)!;
};

const receiveFollowUp = async (text: string, delivered: TaskOutput) => {
  delivering = delivered;

  const earlier = await requester.propose("worker", "Plan the coupon change");

  await earlier.result();
  delivering = undefined;

  const task = await requester.propose("worker", text, {
    follows: earlier.id,
  });

  await task.result();

  return received.at(-1)!;
};

const readingWhole = (recap: TaskRecap, wholeTexts: Record<string, string>) =>
  recap.artifacts.flatMap((recapped) => {
    if (recapped.type !== "text") {
      return [];
    }

    recapped.read = vi.fn(async () => wholeTexts[recapped.name!]!);

    return [recapped];
  });

const written = async (sandbox: ReturnType<typeof fakeSandbox>) => {
  const files = sandbox.writeFiles.mock.calls.flatMap(([batch]) => batch);

  return Object.fromEntries(
    await Promise.all(
      files.map(async ({ path, data }: SandboxFile) => [
        path,
        typeof data === "string"
          ? data
          : await new Response(data as ReadableStream).text(),
      ]),
    ),
  ) as Record<string, string>;
};

const sandboxHolding = (
  files: Record<string, Uint8Array<ArrayBuffer> | undefined>,
  sizes: Record<string, number> = {},
) => {
  const sandbox = fakeSandbox();

  sandbox.listFiles.mockResolvedValue(
    Object.entries(files).map(([name, bytes]) => ({
      name,
      bytes: sizes[name] ?? bytes?.length ?? 0,
    })),
  );

  sandbox.readBytes.mockImplementation(
    async (path) => files[path.slice(SHOTS_DIRECTORY.length + 1)],
  );

  return sandbox;
};

beforeEach(async () => {
  received = [];
  delivering = undefined;
  network = new MemoryRelay();

  const handle = await create({ name: "worker", network, skills: [] });

  worker = await handle.connect({
    onTask: async (task) => {
      received.push(task);

      return delivering;
    },
  });

  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  await requester.close();
  await worker.close();
});

describe("fileSlug", () => {
  it("turns a job's name into a file name", () => {
    expect(fileSlug("test (ubuntu-latest, 20)")).toBe("test-ubuntu-latest-20");
    expect(fileSlug("///")).toBe("attachment");
  });
});

describe("TaskServices.brief", () => {
  it("names every attachment, spots the evidence archive, and seeds the ledger with open rows", async () => {
    const task = await receive("Trim coupon codes", [
      ["stack trace", { name: "trace.txt" }],
      ["zip bytes", { name: "evidence.zip" }],
      [
        JSON.stringify({
          rows: [
            {
              id: "r1",
              text: "Codes are trimmed",
              verdict: "pass",
              note: "seen",
            },
          ],
        }),
        { name: "ledger.json", mimeType: "application/json" },
      ],
    ]);

    const brief = await TaskServices.brief(task, { attachments: "all" });

    expect(brief.request).toBe("Trim coupon codes");

    expect(brief.attachments.map(({ name }) => name)).toEqual([
      "trace.txt",
      "evidence.zip",
      "ledger.json",
    ]);

    expect(brief.hasEvidence).toBe(true);

    expect(brief.ledger).toEqual([
      { id: "r1", text: "Codes are trimmed", verdict: "open", note: null },
    ]);
  });

  it("leaves the attachments out for a skill that takes none", async () => {
    const task = await receive("Focus on pricing", [
      ["{}", { name: "ledger.json" }],
    ]);

    await expect(
      TaskServices.brief(task, { attachments: "none" }),
    ).resolves.toEqual({
      request: "Focus on pricing",
      attachments: [],
      hasEvidence: false,
      ledger: undefined,
      previous: undefined,
    });
  });

  it("seeds rows from the first ledger and numbers a second one like any other file", async () => {
    const task = await receive("Focus on pricing", [
      ["stack trace", { name: "trace.txt" }],
      ["zip bytes", { name: "evidence.zip" }],
      [
        '{"rows": [{"id": "r1", "text": "Codes are trimmed"}]}',
        { name: "ledger.json" },
      ],
      [
        '{"rows": [{"id": "r2", "text": "A second ledger"}]}',
        { name: "ledger.json" },
      ],
    ]);

    const brief = await TaskServices.brief(task, { attachments: "all" });

    expect(brief.attachments.map(({ name }) => name)).toEqual([
      "trace.txt",
      "evidence.zip",
      "ledger.json",
      "ledger-2.json",
    ]);

    expect(brief.hasEvidence).toBe(true);

    expect(brief.ledger).toEqual([
      { id: "r1", text: "Codes are trimmed", verdict: "open", note: null },
    ]);
  });

  it.each([
    ["isn't JSON", "not json"],
    ["has no rows", JSON.stringify({ rows: [] })],
    ["has rows without text", JSON.stringify({ rows: [{ id: "r1" }] })],
    [
      "uses an id twice",
      JSON.stringify({
        rows: [
          { id: "r1", text: "One" },
          { id: "r1", text: "Two" },
        ],
      }),
    ],
  ])("refuses a ledger that %s", async (_label, ledger) => {
    const task = await receive("Trim coupon codes", [
      [ledger, { name: "ledger.json" }],
    ]);

    await expect(
      TaskServices.brief(task, { attachments: "all" }),
    ).rejects.toThrow(/ledger\.json attachment isn't a ledger/);
  });
});

describe("TaskServices.write", () => {
  it("writes the request, every attachment and the seeded ledger, and unpacks the evidence", async () => {
    const sandbox = fakeSandbox();

    const task = await receive("  Trim coupon codes  ", [
      ["stack trace", { name: "trace.txt" }],
      ["zip bytes", { name: "evidence.zip" }],
      [
        JSON.stringify({ rows: [{ id: "a", text: "Codes are trimmed" }] }),
        { name: "ledger.json" },
      ],
    ]);

    await TaskServices.write(
      sandbox as unknown as CodingSandbox,
      await TaskServices.brief(task, { attachments: "all" }),
      task.signal,
    );

    const files = await written(sandbox);

    expect(files[REQUEST_FILE_PATH]).toBe("Trim coupon codes\n");
    expect(files[`${ATTACHMENTS_DIRECTORY}/trace.txt`]).toBe("stack trace");
    expect(files[`${ATTACHMENTS_DIRECTORY}/evidence.zip`]).toBe("zip bytes");

    expect(JSON.parse(files[LEDGER_FILE_PATH]!)).toEqual({
      rows: [
        { id: "a", text: "Codes are trimmed", verdict: "open", note: null },
      ],
    });

    expect(sandbox.unpack).toHaveBeenCalledExactlyOnceWith(
      `${ATTACHMENTS_DIRECTORY}/evidence.zip`,
      EVIDENCE_DIRECTORY,
    );

    expect(Object.keys(files)).toHaveLength(5);
  });

  it("says where the archive is when the evidence can't be unpacked, without failing", async () => {
    const sandbox = fakeSandbox();

    sandbox.unpack.mockResolvedValue(false);

    const task = await receive("Why does checkout fail?", [
      ["not a zip", { name: "evidence.zip" }],
    ]);

    await TaskServices.write(
      sandbox as unknown as CodingSandbox,
      await TaskServices.brief(task, { attachments: "all" }),
      task.signal,
    );

    expect(
      (await written(sandbox))[`${EVIDENCE_DIRECTORY}/UNPACKED.md`],
    ).toContain(`${ATTACHMENTS_DIRECTORY}/evidence.zip`);
  });

  it("writes only the request when nothing came with it", async () => {
    const sandbox = fakeSandbox();
    const task = await receive("Trim coupon codes");

    await TaskServices.write(
      sandbox as unknown as CodingSandbox,
      await TaskServices.brief(task, { attachments: "all" }),
      task.signal,
    );

    expect(await written(sandbox)).toEqual({
      [REQUEST_FILE_PATH]: "Trim coupon codes\n",
    });

    expect(sandbox.unpack).not.toHaveBeenCalled();
  });

  it("hands back the files sent with the task, or with the earlier one, that couldn't be copied in", async () => {
    const sandbox = fakeSandbox();
    const tooLarge = "It is larger than the 100 MB there is room for.";

    sandbox.upload
      .mockResolvedValueOnce({
        taken: [],
        skipped: [{ name: "recording.mov", problem: tooLarge }],
      })
      .mockResolvedValueOnce({
        taken: [],
        skipped: [{ name: "dump.sql", problem: "It is empty." }],
      });

    const task = await receiveFollowUp("Keep codes case-sensitive", []);

    const leftOut = await TaskServices.write(
      sandbox as unknown as CodingSandbox,
      await TaskServices.brief(task, { attachments: "all" }),
      task.signal,
    );

    expect(leftOut).toEqual([
      { name: "recording.mov", problem: tooLarge },
      { name: "dump.sql, sent with the earlier task", problem: "It is empty." },
    ]);

    expect(sandbox.upload).toHaveBeenLastCalledWith(
      [],
      `${PREVIOUS_DIRECTORY}/attachments`,
      task.signal,
    );
  });

  it("writes every text the earlier task delivered whole, even one its recap cut short, and streams its files", async () => {
    const sandbox = fakeSandbox();
    const plan = "Step: trim the code.\n".repeat(2000);
    const summary = "Trim codes before matching them.";

    const task = await receiveFollowUp("Keep codes case-sensitive", [
      artifact(plan, { name: "plan.md" }),
      artifact(summary, { name: "summary.md" }),
      artifact(new File(["zip bytes"], "evidence.zip"), {
        name: "evidence.zip",
      }),
    ]);

    const texts = readingWhole(task.previous!, {
      "plan.md": plan,
      "summary.md": summary,
    });

    expect(texts.map(({ name, truncated }) => [name, truncated])).toEqual(
      expect.arrayContaining([
        ["plan.md", true],
        ["summary.md", undefined],
      ]),
    );

    await TaskServices.write(
      sandbox as unknown as CodingSandbox,
      await TaskServices.brief(task, { attachments: "all" }),
      task.signal,
    );

    const streamed = sandbox.writeFiles.mock.calls
      .flatMap(([files]) => files)
      .find(({ path }) => path === `${PREVIOUS_DIRECTORY}/evidence.zip`);

    const files = await written(sandbox);

    expect(files[`${PREVIOUS_DIRECTORY}/plan.md`]).toBe(plan);
    expect(files[`${PREVIOUS_DIRECTORY}/summary.md`]).toBe(summary);
    expect(files[`${PREVIOUS_DIRECTORY}/evidence.zip`]).toBe("zip bytes");
    expect(streamed?.data).toBeInstanceOf(ReadableStream);

    for (const text of texts) {
      expect(text.read).toHaveBeenCalledOnce();
    }
  });
});

describe("TaskServices.writeCiLogs", () => {
  it("replaces ci/ with every failed job's whole log, and an index naming each log file", async () => {
    const sandbox = fakeSandbox();

    const failure = {
      workflow: "CI",
      steps: ["Run tests"],
      url: "https://github.com/acme/widgets/actions/runs/1/job/11",
    };

    const longLog = "line\n".repeat(5000);

    await TaskServices.writeCiLogs(sandbox as unknown as CodingSandbox, [
      { ...failure, job: "test (ubuntu, 20)", log: longLog },
      { ...failure, job: "test (ubuntu 20)", log: "second" },
      { ...failure, workflow: "Lint", job: "lint", log: "third" },
    ]);

    const [directory, files] = sandbox.replaceDirectory.mock.calls[0]!;

    const byPath = Object.fromEntries(
      files.map(({ path, data }) => [path, data]),
    );

    expect(directory).toBe(CI_DIRECTORY);
    expect(byPath[`${CI_DIRECTORY}/test-ubuntu-20.log`]).toBe(longLog);
    expect(byPath[`${CI_DIRECTORY}/test-ubuntu-20-2.log`]).toBe("second");
    expect(byPath[`${CI_DIRECTORY}/lint.log`]).toBe("third");

    expect(JSON.parse(byPath[CI_FAILURES_FILE_PATH] as string)).toEqual([
      { ...failure, job: "test (ubuntu, 20)", log: "test-ubuntu-20.log" },
      { ...failure, job: "test (ubuntu 20)", log: "test-ubuntu-20-2.log" },
      { ...failure, workflow: "Lint", job: "lint", log: "lint.log" },
    ]);
  });
});

describe("TaskServices.writeReviewFeedback", () => {
  it("replaces review/ with the round's threads and review summaries", async () => {
    const sandbox = fakeSandbox();

    const feedback = {
      threads: [
        {
          id: "T1",
          path: "src/coupons.ts",
          line: 4,
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "C1",
              author: "bob",
              isBot: false,
              body: "Trim it first.",
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
        },
      ],
      reviews: [],
    };

    await TaskServices.writeReviewFeedback(
      sandbox as unknown as CodingSandbox,
      feedback,
    );

    const [directory, files] = sandbox.replaceDirectory.mock.calls[0]!;

    expect(directory).toBe(REVIEW_DIRECTORY);
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe(REVIEW_THREADS_FILE_PATH);
    expect(JSON.parse(files[0]?.data as string)).toEqual(feedback);
  });
});

describe("TaskServices.screenshots", () => {
  const png = new Uint8Array([...PNG_SIGNATURE, 1, 2, 3]);

  it("reads the PNG files dev shot named out of shots/, in name order", async () => {
    const sandbox = sandboxHolding({
      "home-before.png": png,
      "home-after.png": png,
    });

    const shots = await TaskServices.screenshots(
      sandbox as unknown as CodingSandbox,
    );

    expect(sandbox.listFiles).toHaveBeenCalledExactlyOnceWith(SHOTS_DIRECTORY);

    expect(sandbox.readBytes).toHaveBeenCalledWith(
      `${SHOTS_DIRECTORY}/home-after.png`,
      MAX_SCREENSHOT_BYTES,
    );

    expect(shots).toEqual({
      taken: [
        { name: "home-after.png", bytes: png },
        { name: "home-before.png", bytes: png },
      ],
      skipped: [],
      otherFiles: 0,
    });
  });

  it("never reads a file whose name dev shot couldn't have given, and only counts it", async () => {
    const sandbox = sandboxHolding({
      "notes.txt": png,
      "Home.png": png,
      "../escape.png": png,
      "a b.png": png,
      "home.png": png,
    });

    const shots = await TaskServices.screenshots(
      sandbox as unknown as CodingSandbox,
    );

    expect(sandbox.readBytes).toHaveBeenCalledExactlyOnceWith(
      `${SHOTS_DIRECTORY}/home.png`,
      MAX_SCREENSHOT_BYTES,
    );

    expect(shots.taken.map(({ name }) => name)).toEqual(["home.png"]);
    expect(shots.skipped).toEqual([]);
    expect(shots.otherFiles).toBe(4);
  });

  it("leaves a screenshot over the size limit in the sandbox without reading it", async () => {
    const sandbox = sandboxHolding(
      { "huge.png": png, "home.png": png },
      { "huge.png": MAX_SCREENSHOT_BYTES + 1 },
    );

    const shots = await TaskServices.screenshots(
      sandbox as unknown as CodingSandbox,
    );

    expect(sandbox.readBytes).toHaveBeenCalledExactlyOnceWith(
      `${SHOTS_DIRECTORY}/home.png`,
      MAX_SCREENSHOT_BYTES,
    );

    expect(shots.taken.map(({ name }) => name)).toEqual(["home.png"]);

    expect(shots.skipped).toEqual([
      { name: "huge.png", reason: "it is larger than 4 MiB" },
    ]);
  });

  it("reads out no more screenshots than the limit, however many there are", async () => {
    const names = Array.from(
      { length: MAX_SCREENSHOTS + 2 },
      (_, index) => `page-${String(index).padStart(2, "0")}.png`,
    );

    const sandbox = sandboxHolding(
      Object.fromEntries(names.map((name) => [name, png])),
    );

    const shots = await TaskServices.screenshots(
      sandbox as unknown as CodingSandbox,
    );

    expect(sandbox.readBytes).toHaveBeenCalledTimes(MAX_SCREENSHOTS);

    expect(shots.taken.map(({ name }) => name)).toEqual(
      names.slice(0, MAX_SCREENSHOTS),
    );

    expect(shots.skipped).toEqual(
      names.slice(MAX_SCREENSHOTS).map((name) => ({
        name,
        reason: `a task delivers at most ${MAX_SCREENSHOTS} screenshots`,
      })),
    );
  });

  it("leaves out a file that isn't a PNG image, or that couldn't be read whole", async () => {
    const sandbox = sandboxHolding({
      "fake.png": new Uint8Array([1, 2, 3]),
      "gone.png": undefined,
      "home.png": png,
    });

    const shots = await TaskServices.screenshots(
      sandbox as unknown as CodingSandbox,
    );

    expect(shots.taken.map(({ name }) => name)).toEqual(["home.png"]);

    expect(shots.skipped).toEqual([
      { name: "fake.png", reason: "it couldn't be read as a PNG image" },
      { name: "gone.png", reason: "it couldn't be read as a PNG image" },
    ]);
  });

  it("finds nothing when the task took no screenshot", async () => {
    const shots = await TaskServices.screenshots(
      fakeSandbox() as unknown as CodingSandbox,
    );

    expect(shots).toEqual({ taken: [], skipped: [], otherFiles: 0 });
  });
});

describe("TaskServices.recordings", () => {
  const webm = new Uint8Array([...WEBM_SIGNATURE, 1, 2, 3]);

  const sandboxListing = (files: Record<string, number>) => {
    const sandbox = fakeSandbox();

    sandbox.listFiles.mockResolvedValue(
      Object.entries(files).map(([name, bytes]) => ({ name, bytes })),
    );

    sandbox.readStream.mockImplementation(() =>
      (async function* () {
        yield webm;
      })(),
    );

    return sandbox;
  };

  it("streams the WebM files dev record named out of recordings/, in name order, up to their listed size", async () => {
    const sandbox = sandboxListing({ "graph.webm": 7, "drawer.webm": 7 });

    const recordings = await TaskServices.recordings(
      sandbox as unknown as CodingSandbox,
    );

    const bytes = await Array.fromAsync(recordings.taken[0]!.stream);

    expect(sandbox.listFiles).toHaveBeenCalledExactlyOnceWith(
      RECORDINGS_DIRECTORY,
    );

    expect(recordings.taken.map(({ name }) => name)).toEqual([
      "drawer.webm",
      "graph.webm",
    ]);

    expect(sandbox.readStream).toHaveBeenCalledWith(
      `${RECORDINGS_DIRECTORY}/drawer.webm`,
      7,
    );

    expect(bytes).toEqual([webm]);
    expect(recordings.skipped).toEqual([]);
    expect(recordings.otherFiles).toBe(0);
  });

  it("leaves out recordings over the size or count limit, too small to be one, or named as dev record wouldn't", async () => {
    const names = Array.from(
      { length: MAX_RECORDINGS + 1 },
      (_, index) => `clip-${index}.webm`,
    );

    const sandbox = sandboxListing({
      ...Object.fromEntries(names.map((name) => [name, 7])),
      "huge.webm": MAX_RECORDING_BYTES + 1,
      "tiny.webm": 3,
      "Clip.webm": 7,
      "notes.txt": 7,
    });

    const recordings = await TaskServices.recordings(
      sandbox as unknown as CodingSandbox,
    );

    expect(recordings.taken.map(({ name }) => name)).toEqual(
      names.slice(0, MAX_RECORDINGS),
    );

    expect(recordings.skipped).toEqual([
      {
        name: names[MAX_RECORDINGS],
        reason: `a task delivers at most ${MAX_RECORDINGS} recordings`,
      },
      { name: "huge.webm", reason: "it is larger than 200 MiB" },
      { name: "tiny.webm", reason: "it couldn't be read as a WebM video" },
    ]);

    expect(recordings.otherFiles).toBe(2);
  });
});

const streamOf = (...chunks: number[][]) =>
  (async function* () {
    for (const chunk of chunks) yield new Uint8Array(chunk);
  })();

describe("openWebm", () => {
  it("hands back every chunk of a stream that starts as a WebM file does", async () => {
    const video = await openWebm(streamOf(WEBM_SIGNATURE, [1, 2]));

    expect(await Array.fromAsync(video!)).toEqual([
      new Uint8Array(WEBM_SIGNATURE),
      new Uint8Array([1, 2]),
    ]);
  });

  it("refuses a stream that starts otherwise, is empty or can't be read", async () => {
    const unreadable = (async function* () {
      yield* [];
      throw new Error("No such file");
    })();

    const png = streamOf([...PNG_SIGNATURE]);

    await expect(openWebm(png)).resolves.toBeUndefined();
    await expect(openWebm(streamOf())).resolves.toBeUndefined();
    await expect(openWebm(unreadable)).resolves.toBeUndefined();
  });
});
