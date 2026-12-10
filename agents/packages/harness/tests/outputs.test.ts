import type { LabeledContent } from "@agentjam/sdk";
import { FileNotFoundError, FileType, Template, type EntryInfo } from "e2b";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { NOT_TEXT_PROBLEM } from "../src/outputs/constants.js";
import { OutputServices } from "../src/outputs/services.js";
import type { OutputFile, OutputLimits } from "../src/outputs/types.js";
import {
  outputsGuide,
  outputsUpdate,
  outputType,
} from "../src/outputs/utils.js";
import { WorkspaceCommands } from "../src/workspace/commands.js";
import { Workbench } from "../src/workspace/services.js";
import type { Workspace } from "../src/workspace/types.js";
import { fakeE2bSandbox, LAYOUT } from "./fakes.js";

const MB = 1024 * 1024;

const LIMITS: OutputLimits = {
  files: 3,
  fileBytes: 10 * MB,
  totalBytes: 15 * MB,
};

const outputTask = () => ({
  deliver: vi.fn().mockResolvedValue(undefined),
  update: vi.fn().mockResolvedValue(undefined),
  signal: new AbortController().signal,
});

const hidePassword = (text: string) => text.replaceAll("hunter2", "[hidden]");

const textSource = {
  read: async (name: string) => new Blob([name]).stream(),
};

const deliveredOptions = (deliver: ReturnType<typeof outputTask>["deliver"]) =>
  deliver.mock.calls.map(([content]) => (content as LabeledContent).options);

const entry = (path: string, size: number, type = FileType.FILE) =>
  ({ name: path.split("/").at(-1), path, size, type }) as EntryInfo;

const workbench = () =>
  new Workbench({
    template: {
      name: "agentjam-test",
      definition: Template().fromImage("ubuntu:24.04"),
      cpuCount: 2,
      memoryMB: 2048,
      directory: tmpdir(),
      buildCommand: "pnpm --filter agentjam-test template:build",
    },
    layout: LAYOUT,
    envs: {},
    timeoutMs: 60_000,
    maxDeliveryBytes: 4 * MB,
  });

describe("delivering outputs", () => {
  it("delivers each file in name order, keyed apart from what the task delivers, with a type from its extension", async () => {
    const task = outputTask();

    const files: OutputFile[] = [
      { name: "tables/q3.csv", bytes: 2 * MB },
      { name: "chart.png", bytes: 1 * MB },
      { name: "build", bytes: 10 },
    ];

    const outputs = await OutputServices.deliver(files, textSource, task, {
      limits: LIMITS,
    });

    expect(outputs.skipped).toEqual([]);
    expect(task.update).toHaveBeenCalledExactlyOnceWith(outputsUpdate(outputs));

    expect(outputs.delivered.map(({ name }) => name)).toEqual([
      "build",
      "chart.png",
      "tables/q3.csv",
    ]);

    expect(deliveredOptions(task.deliver)).toEqual([
      {
        name: "build",
        mimeType: "application/octet-stream",
        key: "output-build",
      },
      { name: "chart.png", mimeType: "image/png", key: "output-chart.png" },
      {
        name: "tables/q3.csv",
        mimeType: "text/csv",
        key: "output-tables/q3.csv",
      },
    ]);
  });

  it("skips empty, oversized, long-named and surplus files, and those that no longer fit, saying why", async () => {
    const task = outputTask();

    const files: OutputFile[] = [
      { name: "a-empty.txt", bytes: 0 },
      { name: "b-huge.mp4", bytes: 11 * MB },
      { name: `c-${"x".repeat(240)}.md`, bytes: 10 },
      { name: "d-report.pdf", bytes: 9 * MB },
      { name: "e-deck.pptx", bytes: 7 * MB },
      { name: "f-notes.md", bytes: 10 },
      { name: "g-data.json", bytes: 10 },
      { name: "h-extra.txt", bytes: 10 },
    ];

    const outputs = await OutputServices.deliver(files, textSource, task, {
      limits: LIMITS,
    });

    const problems = Object.fromEntries(
      outputs.skipped.map(({ name, problem }) => [name, problem]),
    );

    expect(outputs.delivered.map(({ name }) => name)).toEqual([
      "d-report.pdf",
      "f-notes.md",
      "g-data.json",
    ]);

    expect(problems["a-empty.txt"]).toBe("It is empty.");
    expect(problems["b-huge.mp4"]).toContain("larger than the 10 MB");
    expect(problems[files[2]!.name]).toContain("longer than 240 characters");

    expect(problems["e-deck.pptx"]).toContain(
      "larger than the 6 MB there was room for",
    );

    expect(problems["h-extra.txt"]).toBe(
      "Only the first 3 files are delivered.",
    );
  });

  it("records a file that fails to deliver and carries on, but stops when the task is cancelled", async () => {
    const task = outputTask();

    task.deliver.mockRejectedValueOnce(new Error("Upload refused"));

    const files = [
      { name: "a.txt", bytes: 10 },
      { name: "b.txt", bytes: 10 },
    ];

    const outputs = await OutputServices.deliver(files, textSource, task, {
      limits: LIMITS,
    });

    const controller = new AbortController();
    controller.abort(new Error("Cancelled"));
    const cancelled = { ...outputTask(), signal: controller.signal };

    expect(outputs).toEqual({
      delivered: [{ name: "b.txt", bytes: 10 }],
      skipped: [{ name: "a.txt", problem: "Upload refused" }],
    });

    await expect(
      OutputServices.deliver(files, textSource, cancelled, {
        limits: LIMITS,
      }),
    ).rejects.toThrow("Cancelled");

    expect(cancelled.deliver).not.toHaveBeenCalled();
  });

  it("sends no update when there are no outputs", async () => {
    const task = outputTask();

    await OutputServices.deliver([], textSource, task);

    expect(task.update).not.toHaveBeenCalled();
  });

  it("delivers only text files, each redacted, when given a redactor", async () => {
    const task = outputTask();

    const files = [
      { name: "evidence.png", bytes: 10 },
      { name: "requests.json", bytes: 10 },
    ];

    const source = {
      read: async () => new Blob(['{"password":"hunter2"}']).stream(),
    };

    const outputs = await OutputServices.deliver(files, source, task, {
      redact: hidePassword,
    });

    const [content] = task.deliver.mock.calls[0]!;

    expect(outputs).toEqual({
      delivered: [{ name: "requests.json", bytes: 10 }],
      skipped: [{ name: "evidence.png", problem: NOT_TEXT_PROBLEM }],
    });

    expect((content as LabeledContent).content).toBe('{"password":"[hidden]"}');
  });
});

describe("outputs text", () => {
  it("tells the model where outputs go and the limits they're held to", () => {
    const guide = outputsGuide(LAYOUT.outputs);
    const redacted = outputsGuide(LAYOUT.outputs, { redact: hidePassword });

    expect(guide).toContain(
      `Anything you write to ${LAYOUT.outputs}/ is delivered`,
    );

    expect(guide).toContain("up to 10, at most 50 MB each and 200 MB together");
    expect(guide).not.toContain("Only text files");
    expect(redacted).toContain("Only text files, such as Markdown");
  });

  it("sums up what was delivered and what wasn't, and nothing when there were no outputs", () => {
    const outputs = {
      delivered: [
        { name: "chart.png", bytes: 2 * MB },
        { name: "q3.csv", bytes: 1024 },
      ],
      skipped: [{ name: "empty.txt", problem: "It is empty." }],
    };

    expect(outputsUpdate(outputs)).toBe(
      "Delivered chart.png (2 MB) and q3.csv (1 KB) from the outputs directory. " +
        "Didn't deliver empty.txt: It is empty.",
    );

    expect(outputsUpdate({ delivered: [], skipped: [] })).toBeUndefined();
  });

  it("types a file by its extension, ignoring case", () => {
    expect(outputType("DECK.PPTX")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );

    expect(outputType("captions.srt")).toBe("application/x-subrip");
    expect(outputType("Makefile")).toBe("application/octet-stream");
  });
});

describe("a workbench's outputs", () => {
  it("delivers the files under its outputs directory by their paths there, held to its delivery size", async () => {
    const sandbox = fakeE2bSandbox();
    const workspace = { sandbox } as Workspace;
    const task = outputTask();

    vi.spyOn(WorkspaceCommands, "listFiles").mockResolvedValue([
      { path: `${LAYOUT.outputs}/charts/q3.png`, bytes: 1 * MB },
      { path: `${LAYOUT.outputs}/recording.webm`, bytes: 5 * MB },
    ]);

    const readStream = vi
      .spyOn(WorkspaceCommands, "readStream")
      .mockResolvedValue(new Blob(["png"]).stream());

    const outputs = await workbench().deliverOutputs(workspace, task);

    expect(outputs.delivered).toEqual([
      { name: "charts/q3.png", bytes: 1 * MB },
    ]);

    expect(outputs.skipped[0]!.problem).toContain("larger than the 4 MB");

    expect(readStream).toHaveBeenCalledExactlyOnceWith(
      sandbox,
      `${LAYOUT.outputs}/charts/q3.png`,
    );
  });

  it("states the delivery size cap in its guide, keeping a redactor", () => {
    const guide = workbench().outputsGuide({ redact: hidePassword });

    expect(guide).toContain("at most 4 MB each");
    expect(guide).toContain("Only text files");
  });

  it("lists only the files under a directory, and nothing when it doesn't exist", async () => {
    const sandbox = fakeE2bSandbox();

    const list = vi
      .spyOn(sandbox.files, "list")
      .mockResolvedValueOnce([
        entry(`${LAYOUT.outputs}/charts`, 0, FileType.DIR),
        entry(`${LAYOUT.outputs}/charts/q3.png`, 300),
      ])
      .mockRejectedValueOnce(new FileNotFoundError("No such directory"));

    expect(await WorkspaceCommands.listFiles(sandbox, LAYOUT.outputs)).toEqual([
      { path: `${LAYOUT.outputs}/charts/q3.png`, bytes: 300 },
    ]);

    expect(await WorkspaceCommands.listFiles(sandbox, LAYOUT.outputs)).toEqual(
      [],
    );

    expect(list).toHaveBeenCalledWith(LAYOUT.outputs, { depth: 8 });
  });

  it("empties a directory whether or not it exists", async () => {
    const sandbox = fakeE2bSandbox();

    const remove = vi
      .spyOn(sandbox.files, "remove")
      .mockRejectedValueOnce(new FileNotFoundError("No such directory"));

    const makeDir = vi.spyOn(sandbox.files, "makeDir").mockResolvedValue(true);

    await WorkspaceCommands.emptyDir(sandbox, LAYOUT.outputs);

    expect(remove).toHaveBeenCalledWith(LAYOUT.outputs);
    expect(makeDir).toHaveBeenCalledWith(LAYOUT.outputs);
  });
});
