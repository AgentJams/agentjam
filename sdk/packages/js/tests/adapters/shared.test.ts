import { afterEach, describe, expect, it, vi } from "vitest";
import {
  constructModelContent,
  constructTaskContent,
  convertFiles,
  maxDocumentBytes,
  maxImageBytes,
  maxShownBytes,
  maxShownFiles,
  maxTextBytes,
  toHistory,
} from "../../src/adapters/shared.js";
import { constructLinkedFile, constructMemoryFile } from "../../src/files.js";
import type { IncomingMessage, TaskRecap } from "../../src/types.js";
import {
  archive,
  chart,
  chartBase64,
  notes,
  receiveFile,
  report,
  reportBase64,
} from "../files.js";

const recap: TaskRecap = {
  id: "t1",
  requester: "alice",
  text: "Draft a post",
  attachments: [],
  status: "completed",
  updates: [],
  artifacts: [
    {
      id: "a1",
      type: "text",
      text: "First draft",
      read: async () => "First draft",
    },
  ],
  history: [],
  omitted: [],
  createdAt: new Date("2026-11-17T00:00:00.000Z"),
};

const sized = (name: string, type: string, bytes: number) =>
  new File([new Uint8Array(bytes)], name, { type });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("convertFiles", () => {
  it("shows an image as an image part after a line naming it", async () => {
    expect(await convertFiles([chart])).toEqual([
      { type: "text", text: 'File "chart.png" (image/png, 4 bytes):' },
      {
        type: "image",
        name: "chart.png",
        mimeType: "image/png",
        data: chartBase64,
      },
    ]);
  });

  it("shows a PDF as a document part after a line naming it", async () => {
    expect(await convertFiles([report])).toEqual([
      { type: "text", text: 'File "q3.pdf" (application/pdf, 8 bytes):' },
      {
        type: "document",
        name: "q3.pdf",
        mimeType: "application/pdf",
        data: reportBase64,
      },
    ]);
  });

  it("inlines a text file under its name", async () => {
    expect(await convertFiles([notes])).toEqual([
      { type: "text", text: 'File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2' },
    ]);
  });

  it.each([
    "text/markdown",
    "text/plain; charset=utf-8",
    "application/json",
    "application/ld+json",
    "application/xml",
    "application/yaml",
  ])("inlines %s as text", async (type) => {
    const [part] = await convertFiles([
      new File(["key: value"], "f", { type }),
    ]);

    expect(part).toEqual({
      type: "text",
      text: expect.stringMatching(/\nkey: value$/),
    });
  });

  it("truncates a text file past the size cap, and says so", async () => {
    const file = new File(["x".repeat(maxTextBytes + 10)], "log.txt", {
      type: "text/plain",
    });

    const [part] = await convertFiles([file]);

    expect(part).toEqual({
      type: "text",
      text: `File "log.txt" (text/plain, ${maxTextBytes + 10} bytes):\n${"x".repeat(maxTextBytes)}\n[Truncated to the first ${maxTextBytes} of ${maxTextBytes + 10} bytes]`,
    });
  });

  it("streams only the start of a received text file, however little it may buffer", async () => {
    const file = constructMemoryFile(
      { id: "f1", name: "log.txt", mimeType: "text/plain" },
      new Blob(["x".repeat(maxTextBytes * 3)]),
      { maxBufferedBytes: 1 },
    );

    const [part] = await convertFiles([file]);

    expect(part).toEqual({
      type: "text",
      text: `File "log.txt" (text/plain, ${maxTextBytes * 3} bytes):\n${"x".repeat(maxTextBytes)}\n[Truncated to the first ${maxTextBytes} of ${maxTextBytes * 3} bytes]`,
    });
  });

  it("describes a received image of unknown size without downloading it", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const file = constructLinkedFile(
      { id: "f1", name: "huge.png", mimeType: "image/png" },
      "https://blobs.example/huge.png",
      { maxBufferedBytes: 1 },
    );

    expect(await convertFiles([file])).toEqual([
      {
        type: "text",
        text: 'File "huge.png" (image/png, unknown size) is attached but can\'t be shown.',
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("describes a file of an unsupported type instead of showing it", async () => {
    const untyped = new File(["?"], "blob");

    expect(await convertFiles([archive, untyped])).toEqual([
      {
        type: "text",
        text: 'File "logs.zip" (application/zip, 3 bytes) is attached but can\'t be shown.',
      },
      {
        type: "text",
        text: 'File "blob" (unknown type, 1 bytes) is attached but can\'t be shown.',
      },
    ]);
  });

  it("describes an image or PDF over its per-file cap", async () => {
    const parts = await convertFiles([
      sized("huge.png", "image/png", maxImageBytes + 1),
      sized("huge.pdf", "application/pdf", maxDocumentBytes + 1),
    ]);

    expect(parts.map((part) => part.type)).toEqual(["text", "text"]);
    expect(parts[0]).toMatchObject({
      text: expect.stringMatching(/^File "huge.png" .* can't be shown\.$/),
    });
  });

  it("describes the files past the count cap", async () => {
    const files = Array.from(
      { length: maxShownFiles + 1 },
      (_, index) => new File(["hi"], `${index}.txt`, { type: "text/plain" }),
    );

    const parts = await convertFiles(files);

    expect(parts).toHaveLength(maxShownFiles + 1);
    expect(parts.at(-2)).toEqual({
      type: "text",
      text: `File "${maxShownFiles - 1}.txt" (text/plain, 2 bytes):\nhi`,
    });
    expect(parts.at(-1)).toEqual({
      type: "text",
      text: `File "${maxShownFiles}.txt" (text/plain, 2 bytes) is attached but can't be shown.`,
    });
  });

  it("describes the files that would take the call past its byte cap, and shows smaller ones after", async () => {
    const fitting = Math.floor(maxShownBytes / maxDocumentBytes);
    const documents = Array.from({ length: fitting + 1 }, (_, index) =>
      sized(`${index}.pdf`, "application/pdf", maxDocumentBytes),
    );

    const parts = await convertFiles([...documents, notes]);
    const shown = parts.filter((part) => part.type === "document");

    expect(shown).toHaveLength(fitting);
    expect(parts.at(-2)).toMatchObject({
      text: expect.stringMatching(/^File "\d+\.pdf" .* can't be shown\.$/),
    });
    expect(parts.at(-1)).toMatchObject({
      text: expect.stringMatching(/^File "notes.csv"/),
    });
  });

  it("shows nothing for no files", async () => {
    expect(await convertFiles([])).toEqual([]);
  });
});

describe("constructModelContent", () => {
  it("keeps the text and converts the attachments' files", async () => {
    const content = await constructModelContent({
      text: "Summarize",
      attachments: [receiveFile(notes, "a")],
    });

    expect(content).toEqual({
      text: "Summarize",
      files: [
        {
          type: "text",
          text: 'File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2',
        },
      ],
    });
  });
});

describe("constructTaskContent", () => {
  it("shows the task's text alone when it has no input and follows no task", async () => {
    const content = await constructTaskContent({
      text: "Draft a post",
      input: undefined,
      previous: undefined,
      attachments: [],
    });

    expect(content).toEqual({ text: "Draft a post", files: [] });
  });

  it("adds the task's input and a recap of the task it follows up on", async () => {
    const content = await constructTaskContent({
      text: "Make it shorter",
      input: { words: 50 },
      previous: recap,
      attachments: [receiveFile(notes, "a")],
    });

    expect(content.text).toBe(
      `Make it shorter\n\nInput: {"words":50}\n\nThe task's files, which you can attach: [{"fileId":"a","name":"notes.csv"}]\n\nThis task follows up on task t1, which you ran for alice. Its recap: ${JSON.stringify(recap)}`,
    );
    expect(content.files).toHaveLength(1);
  });
});

describe("toHistory", () => {
  const message: IncomingMessage = {
    id: "2",
    conversationId: "c",
    from: "alice",
    to: "bob",
    text: "Thanks",
    history: [
      { id: "1", conversationId: "c", from: "bob", to: "alice", text: "Done" },
    ],
    attachments: [],
  };

  it("maps earlier turns from the receiver's point of view", () => {
    expect(toHistory(message)).toEqual([{ role: "assistant", text: "Done" }]);
  });

  it("starts with a recap of the task the message is about", () => {
    expect(toHistory({ ...message, task: recap })).toEqual([
      {
        role: "user",
        text: `This conversation is about task t1, which you ran for alice. Its recap: ${JSON.stringify(recap)}`,
      },
      { role: "assistant", text: "Done" },
    ]);
  });

  it("ends by saying a steering message can't change the work in progress", () => {
    expect(toHistory({ ...message, taskId: "t1", steer: true })).toEqual([
      { role: "assistant", text: "Done" },
      {
        role: "user",
        text: "The next message asks to change task t1 while it runs, which the work in progress can't take, so answer it and say the change may need a follow-up once the task ends.",
      },
    ]);
  });
});
