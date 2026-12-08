import { truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertAttachmentTotal,
  constructUpload,
  ForwardedFile,
  maxAttachmentBytes,
} from "../src/attachments.js";
import { constructLinkedFile } from "../src/files.js";
import type {
  Attachment,
  Connection,
  EnvelopeDraft,
  IncomingTask,
  Proposal,
  Relay,
} from "../src/index.js";
import {
  accept,
  AgentJamError,
  attachment,
  fileAt,
  MemoryRelay,
  TimeoutError,
} from "../src/index.js";
import type { AttachmentRef } from "../src/protocol.js";
import { requestArtifactText, requestFileLink } from "../src/relay/links.js";
import { isSized, uploadFile } from "../src/relay/uploads.js";
import { receiveFile, report } from "./files.js";
import {
  bodyText,
  launch,
  manualRelay,
  sleep,
  startFirstRunsRightAway,
} from "./helpers.js";

type Upload = NonNullable<Connection["upload"]>;

type ProposalDraft = Extract<EnvelopeDraft, { type: "task.propose" }>;

const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);

const account = { apiUrl: "https://api.example", apiKey: "key" };

const dataUrl = (text: string, mimeType = "text/plain") =>
  `data:${mimeType};base64,${Buffer.from(text).toString("base64")}`;

async function* bytes() {
  yield new Uint8Array([1, 2]);
}

async function* lines() {
  yield "a,b\n";
  yield "1,2\n";
}

const describeAttachment = async (received: Attachment) => ({
  id: received.id,
  type: received.type,
  name: received.name,
  mimeType: received.mimeType,
  text: await received.text(),
});

/** Wraps `relay` so its connections upload through `upload`. */
const uploadingRelay = (relay: Relay, upload: Upload): Relay => ({
  create: (...args) => relay.create(...args),
  update: (...args) => relay.update(...args),
  connect: async (...args) => ({ ...(await relay.connect(...args)), upload }),
});

/** Wraps `relay` so the envelopes its connections send and the names of the files they upload are recorded. */
const recordingRelay = (relay: Relay) => {
  const sent: EnvelopeDraft[] = [];
  const uploaded: string[] = [];

  const recording: Relay = {
    create: (...args) => relay.create(...args),
    update: (...args) => relay.update(...args),
    connect: async (...args) => {
      const connection = await relay.connect(...args);

      return {
        ...connection,
        send: async (envelope) => {
          sent.push(envelope);
          await connection.send(envelope);
        },
        upload: async (source, signal) => {
          uploaded.push(source.name);

          return connection.upload!(source, signal);
        },
      };
    },
  };

  return { relay: recording, sent, uploaded };
};

const findProposal = (sent: EnvelopeDraft[], to: string) =>
  sent.find(
    (envelope): envelope is ProposalDraft =>
      envelope.type === "task.propose" && envelope.to === to,
  );

const proposalOf = (
  url: string,
  attachments: AttachmentRef[] = [
    { attachmentId: "a1", name: "notes.txt", mimeType: "text/plain", url },
  ],
) => ({
  type: "task.propose" as const,
  id: "p",
  from: "alice",
  to: "reporter",
  text: "Summarize",
  attachments,
});

/** Connects "reporter" through `relay`, delivers it a proposal from "alice" attaching `refs`, and returns what it received. */
const receiveProposal = async (
  relay: ReturnType<typeof manualRelay>,
  upload: Upload,
  refs?: AttachmentRef[],
) => {
  const proposals: Proposal[] = [];
  const reporter = await launch({
    name: "reporter",
    network: uploadingRelay(relay.relay, upload),
    onProposal: (proposal) => {
      proposals.push(proposal);
      return accept();
    },
    onTask: () => "done",
  });

  await relay.deliver(proposalOf("https://files.example/a1", refs));

  return { reporter, attachments: proposals[0]!.attachments };
};

/** Has "bob" return `report` for the task "alice" proposes, while "carol" keeps the attachments of every task it runs. */
const deliverReport = async () => {
  const { relay, sent, uploaded } = recordingRelay(new MemoryRelay());
  const received: Attachment[][] = [];
  await launch({ name: "bob", network: relay, onTask: () => report });
  await launch({
    name: "carol",
    network: relay,
    onTask: (task) => {
      received.push(task.attachments);
      return "done";
    },
  });

  const alice = await launch({ name: "alice", network: relay });
  const task = await alice.propose("bob", "Write the Q3 report");
  const artifacts = await task.result();

  return { alice, task, artifacts, sent, uploaded, received };
};

const openSparse = async (size: number) => {
  const path = join(tmpdir(), `agentjam-${crypto.randomUUID()}.bin`);
  await writeFile(path, "");
  await truncate(path, size);

  return fileAt(path);
};

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await startFirstRunsRightAway();
});

describe("attachments", () => {
  it("reach onProposal and the task, downloaded with their names and types", async () => {
    const relay = new MemoryRelay();
    const proposals: Proposal[] = [];
    const tasks: IncomingTask[] = [];
    await launch({
      name: "reporter",
      network: relay,
      onProposal: (proposal) => {
        proposals.push(proposal);
        return accept();
      },
      onTask: (task) => {
        tasks.push(task);
        return "done";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const task = await alice.propose("reporter", "Summarize", {
      attachments: [
        "plain notes",
        new File(["<p>hi</p>"], "page.html", { type: "text/html" }),
        attachment(lines(), { name: "table.csv", mimeType: "text/csv" }),
      ],
    });
    await task.result();

    const expected = [
      { name: "attachment.txt", mimeType: "text/plain", text: "plain notes" },
      { name: "page.html", mimeType: "text/html", text: "<p>hi</p>" },
      { name: "table.csv", mimeType: "text/csv", text: "a,b\n1,2\n" },
    ].map((labels) => expect.objectContaining({ type: "file", ...labels }));

    await expect(
      Promise.all(proposals[0]!.attachments.map(describeAttachment)),
    ).resolves.toEqual(expected);
    await expect(
      Promise.all(tasks[0]!.attachments.map(describeAttachment)),
    ).resolves.toEqual(expected);
  });

  it("reach every run of a schedule", async () => {
    const relay = new MemoryRelay();
    const runs: IncomingTask[] = [];
    await launch({
      name: "reporter",
      network: relay,
      onTask: (task) => {
        runs.push(task);
        return "digest";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    await alice.schedule("reporter", "Weekly digest", {
      cron: { expression: "0 9 * * 1" },
      attachments: [attachment("Sources: a, b", { name: "sources.txt" })],
    });
    while (runs.length === 0) await sleep(5);

    expect(runs[0]!.scheduleId).toBeDefined();
    await expect(runs[0]!.attachments[0]!.text()).resolves.toBe(
      "Sources: a, b",
    );
  });

  it("upload concurrently before the proposal is sent, which names them by upload id", async () => {
    const { relay, sent } = manualRelay();
    const upload = vi.fn<Upload>(async (file) => `upload-${file.name}`);
    const alice = await launch({
      name: "alice",
      network: uploadingRelay(relay, upload),
    });

    const proposing = alice.propose("reporter", "Summarize", {
      attachments: [
        attachment("one", { name: "1.txt" }),
        attachment("two", { name: "2.txt" }),
      ],
      timeoutMs: 50,
    });

    while (sent.length === 0) await sleep(5);

    expect(upload).toHaveBeenCalledTimes(2);
    expect(sent[0]).toMatchObject({
      type: "task.propose",
      attachments: [
        { attachmentId: "upload-1.txt" },
        { attachmentId: "upload-2.txt" },
      ],
    });

    await expect(proposing).rejects.toBeInstanceOf(TimeoutError);
  });

  it("stop uploading and send nothing once the proposal is aborted", async () => {
    const { relay, sent } = manualRelay();
    const controller = new AbortController();
    const upload = vi.fn<Upload>(
      (_, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    );

    const alice = await launch({
      name: "alice",
      network: uploadingRelay(relay, upload),
    });

    const proposing = alice.propose("reporter", "Summarize", {
      attachments: ["notes"],
      signal: controller.signal,
    });

    while (upload.mock.calls.length === 0) await sleep(5);
    controller.abort(new Error("changed my mind"));

    await expect(proposing).rejects.toThrow("changed my mind");
    expect(sent).toEqual([]);
  });

  it("refuse more than 10 before uploading any", async () => {
    const { relay } = manualRelay();
    const upload = vi.fn<Upload>(async () => "upload");
    const alice = await launch({
      name: "alice",
      network: uploadingRelay(relay, upload),
    });

    await expect(
      alice.propose("reporter", "Summarize", {
        attachments: Array.from({ length: 11 }, () => "page"),
      }),
    ).rejects.toThrow("Attach at most 10 files, not 11");
    expect(upload).not.toHaveBeenCalled();
  });

  it("need a relay that stores files", async () => {
    const { relay } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });

    await expect(
      alice.propose("reporter", "Summarize", { attachments: ["notes"] }),
    ).rejects.toThrow("This relay doesn't take attachments");
  });

  it("reach handlers before downloading, failing only once a missing file is read", async () => {
    const { relay, deliver } = manualRelay();
    const proposals: Proposal[] = [];
    await launch({
      name: "reporter",
      network: relay,
      onProposal: (proposal) => {
        proposals.push(proposal);
        return accept();
      },
      onTask: () => "done",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("gone", { status: 404, statusText: "Not Found" }),
    );

    await deliver(proposalOf("https://blobs.example/notes.txt"));

    expect(fetch).not.toHaveBeenCalled();
    expect(proposals[0]?.attachments[0]).toMatchObject({
      name: "notes.txt",
      mimeType: "text/plain",
    });
    await expect(proposals[0]!.attachments[0]!.text()).rejects.toThrow(
      "Couldn't download file notes.txt: storage answered with 404",
    );
  });

  it("answer with an error when the relay sends one without a link", async () => {
    const { relay, deliver, sent } = manualRelay();
    await launch({ name: "reporter", network: relay, onProposal: accept });

    await deliver(proposalOf(""));

    expect(sent).toEqual([
      expect.objectContaining({
        type: "error",
        replyTo: "p",
        error: "The relay sent attachment a1 without a link to download it",
      }),
    ]);
  });

  it("download from the links the relay signs", async () => {
    const { relay, deliver } = manualRelay();
    const proposals: Proposal[] = [];
    await launch({
      name: "reporter",
      network: relay,
      onProposal: (proposal) => {
        proposals.push(proposal);
        return accept();
      },
      onTask: () => "done",
    });

    await deliver(proposalOf(dataUrl("Meeting notes")));

    await expect(
      describeAttachment(proposals[0]!.attachments[0]!),
    ).resolves.toEqual({
      id: "a1",
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      text: "Meeting notes",
    });
  });
});

describe("message attachments", () => {
  it("reach a question about a task and come back with its reply", async () => {
    const relay = new MemoryRelay();
    const replies: Attachment[][] = [];
    await launch({
      name: "designer",
      network: relay,
      onTask: async (task) => {
        const reply = await task.send("This style?", {
          attachments: [
            attachment("sketch", { name: "style.png", mimeType: "image/png" }),
          ],
        });

        replies.push(reply.attachments);
        return reply.text;
      },
    });

    const questions: Attachment[][] = [];
    const alice = await launch({
      name: "alice",
      network: relay,
      onMessage: (message) => {
        questions.push(message.attachments);
        return { text: "Warmer", attachments: ["warm palette"] };
      },
    });

    const task = await alice.propose("designer", "Make a video");
    await task.result();

    await expect(describeAttachment(questions[0]![0]!)).resolves.toMatchObject({
      name: "style.png",
      mimeType: "image/png",
      text: "sketch",
    });

    await expect(describeAttachment(replies[0]![0]!)).resolves.toMatchObject({
      name: "attachment.txt",
      text: "warm palette",
    });
  });

  it("refuse a message outside a task before uploading any", async () => {
    const { relay, sent } = manualRelay();
    const upload = vi.fn<Upload>();
    const alice = await launch({
      name: "alice",
      network: uploadingRelay(relay, upload),
    });

    await expect(
      alice.send("bob", "Look", { attachments: ["notes"] }),
    ).rejects.toThrow(
      new AgentJamError(
        "Only a message about a task, or a reply to one, can carry attachments",
      ),
    );

    expect(upload).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("answer with an error when onMessage attaches files to a message outside a task", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "bob",
      network: relay,
      onMessage: () => ({ text: "Here", attachments: ["notes"] }),
    });

    const alice = await launch({ name: "alice", network: relay });

    await expect(alice.send("bob", "Files?")).rejects.toThrow(
      "Only a message about a task, or a reply to one, can carry attachments",
    );
  });
});

describe("forwarded files", () => {
  it("send a received attachment by its task file, without downloading or uploading it again", async () => {
    const { relay, sent, uploaded } = recordingRelay(new MemoryRelay());
    const received: Attachment[][] = [];
    await launch({
      name: "carol",
      network: relay,
      onTask: (task) => {
        received.push(task.attachments);
        return "done";
      },
    });

    await launch({
      name: "bob",
      network: relay,
      onTask: async (task, agent) => {
        await agent.propose("carol", "Summarize", {
          attachments: task.attachments,
        });
        return "forwarded";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    vi.spyOn(globalThis, "fetch");

    const task = await alice.propose("bob", "Pass these on", {
      attachments: [attachment("Meeting notes", { name: "notes.txt" })],
    });

    await task.result();
    while (received.length === 0) await sleep(5);
    const [upload] = findProposal(sent, "bob")?.attachments ?? [];

    expect(fetch).not.toHaveBeenCalled();
    expect(uploaded).toEqual(["notes.txt"]);
    expect(findProposal(sent, "carol")?.attachments).toEqual([
      {
        attachmentId: uuid,
        source: {
          requester: "alice",
          taskId: task.id,
          kind: "attachment",
          id: upload?.attachmentId,
        },
      },
    ]);
    await expect(describeAttachment(received[0]![0]!)).resolves.toMatchObject({
      name: "notes.txt",
      mimeType: "text/plain",
      text: "Meeting notes",
    });
  });

  it("send a file artifact of a completed task by its task file", async () => {
    const { alice, task, artifacts, sent, uploaded, received } =
      await deliverReport();

    await alice.propose("carol", "Summarize these", {
      attachments: artifacts.filter((artifact) => artifact.type === "file"),
    });

    while (received.length === 0) await sleep(5);

    expect(uploaded).toEqual(["q3.pdf"]);
    expect(findProposal(sent, "carol")?.attachments).toEqual([
      {
        attachmentId: uuid,
        source: {
          requester: "alice",
          taskId: task.id,
          kind: "artifact",
          id: artifacts[0]!.id,
        },
      },
    ]);
    await expect(describeAttachment(received[0]![0]!)).resolves.toMatchObject({
      name: "q3.pdf",
      mimeType: "application/pdf",
      text: "%PDF-1.7",
    });
  });

  it("rename a forwarded file through its labels", async () => {
    const { alice, artifacts, sent, received } = await deliverReport();
    const [pdf] = artifacts.filter((artifact) => artifact.type === "file");

    await alice.propose("carol", "Summarize this", {
      attachments: [
        attachment(pdf!, { name: "q3-final.pdf", mimeType: "x/pdf" }),
      ],
    });

    while (received.length === 0) await sleep(5);

    expect(findProposal(sent, "carol")?.attachments).toEqual([
      expect.objectContaining({ name: "q3-final.pdf", mimeType: "x/pdf" }),
    ]);
    expect(received[0]![0]).toMatchObject({
      name: "q3-final.pdf",
      mimeType: "x/pdf",
    });
  });

  it("upload only the local files among forwarded ones, keeping their order", async () => {
    const { alice, artifacts, sent, uploaded, received } =
      await deliverReport();
    const [pdf] = artifacts.filter((artifact) => artifact.type === "file");

    await alice.propose("carol", "Compare these", {
      attachments: [pdf!, "notes", attachment(pdf!, { name: "copy.pdf" })],
    });

    while (received.length === 0) await sleep(5);
    const forwarded = findProposal(sent, "carol")?.attachments;

    expect(uploaded).toEqual(["q3.pdf", "attachment.txt"]);
    expect(forwarded).toEqual([
      expect.objectContaining({ source: expect.anything() }),
      { attachmentId: uuid },
      expect.objectContaining({ source: expect.anything(), name: "copy.pdf" }),
    ]);
    expect(forwarded?.[0]?.attachmentId).not.toBe(forwarded?.[2]?.attachmentId);
    expect(received[0]!.map(({ name }) => name)).toEqual([
      "q3.pdf",
      "attachment.txt",
      "copy.pdf",
    ]);
  });

  it("count toward the 8 GiB total, refusing before anything uploads", async () => {
    const relay = manualRelay();
    const upload = vi.fn<Upload>(async () => "upload");
    const { reporter, attachments } = await receiveProposal(relay, upload, [
      {
        attachmentId: "a1",
        name: "video.mp4",
        size: maxAttachmentBytes,
        url: "https://files.example/a1",
      },
    ]);

    const proposing = reporter.propose("bob", "Edit this", {
      attachments: [...attachments, "cut at 0:42"],
    });

    await expect(proposing).rejects.toThrow(
      `An envelope's attachments can total at most 8 GiB, not ${maxAttachmentBytes + 11} bytes`,
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it("upload a received file whose task file isn't known", async () => {
    const relay = manualRelay();
    const upload = vi.fn<Upload>(async (file) => `upload-${file.name}`);
    const { reporter } = await receiveProposal(relay, upload);

    const proposing = reporter.propose("bob", "Summarize", {
      attachments: [receiveFile(report)],
      timeoutMs: 50,
    });

    while (!findProposal(relay.sent, "bob")) await sleep(5);

    expect(upload).toHaveBeenCalledOnce();
    expect(findProposal(relay.sent, "bob")?.attachments).toEqual([
      { attachmentId: "upload-q3.pdf" },
    ]);
    await expect(proposing).rejects.toBeInstanceOf(TimeoutError);
  });

  it("reach a MemoryRelay that never linked them as an error", async () => {
    const relay = new MemoryRelay();
    await launch({ name: "bob", network: relay, onTask: () => "done" });
    const alice = await launch({ name: "alice", network: relay });

    const stray = constructLinkedFile(
      { id: "a9", name: "stray.txt" },
      "data:,stray",
      {
        maxBufferedBytes: 64,
        source: {
          requester: "carol",
          taskId: "t0",
          kind: "attachment",
          id: "a9",
        },
      },
    );

    const proposing = alice.propose("bob", "Summarize", {
      attachments: [stray],
    });

    await expect(proposing).rejects.toThrow("No attachment a9 of task t0");
  });
});

describe("constructUpload", () => {
  it("names text and labels bytes by default, leaving streams unread", async () => {
    const text = await constructUpload("hello");
    const binary = await constructUpload(bytes());
    const lined = await constructUpload(lines());

    expect([text.name, text.type]).toEqual(["attachment.txt", "text/plain"]);
    expect([binary.name, binary.type]).toEqual([
      "attachment",
      "application/octet-stream",
    ]);
    expect([lined.name, lined.type]).toEqual(["attachment.txt", "text/plain"]);
    expect(binary).not.toBeInstanceOf(File);
  });

  it("streams text as UTF-8 bytes from its first piece on", async () => {
    const lined = await constructUpload(lines());
    const pieces: Uint8Array[] = [];

    if (!isSized(lined)) {
      for await (const piece of lined.stream) pieces.push(piece);
    }

    expect(Buffer.concat(pieces).toString()).toBe("a,b\n1,2\n");
  });

  it("lets labels override a file's own name and type", async () => {
    const original = new File(["x"], "draft.md", { type: "text/markdown" });

    const relabeled = await constructUpload(
      attachment(original, { name: "final.md" }),
    );

    expect(await constructUpload(original)).toBe(original);
    expect([relabeled.name, relabeled.type]).toEqual([
      "final.md",
      "text/markdown",
    ]);
  });
});

describe("assertAttachmentTotal", () => {
  it("accepts files on disk totaling 8 GiB without reading them, counting streams as empty", async () => {
    const files = [await openSparse(maxAttachmentBytes), await openSparse(0)];
    const stream = await constructUpload(bytes());

    expect(() => assertAttachmentTotal([...files, stream])).not.toThrow();
  });

  it("refuses files totaling more than 8 GiB", async () => {
    const files = [await openSparse(maxAttachmentBytes), await openSparse(1)];

    expect(() => assertAttachmentTotal(files)).toThrow(
      `An envelope's attachments can total at most 8 GiB, not ${maxAttachmentBytes + 1} bytes`,
    );
  });

  it("counts forwarded files of known size along with uploads, and those of unknown size as empty", async () => {
    const ref = { attachmentId: "f1" };
    const forwarded = new ForwardedFile(ref, maxAttachmentBytes);
    const unsized = new ForwardedFile(ref, undefined);

    expect(() => assertAttachmentTotal([forwarded, unsized])).not.toThrow();
    expect(() =>
      assertAttachmentTotal([forwarded, new File(["x"], "x.txt")]),
    ).toThrow(
      `An envelope's attachments can total at most 8 GiB, not ${maxAttachmentBytes + 1} bytes`,
    );
  });
});

describe("uploadFile", () => {
  it("requests a form from the API, then posts the file to storage with its fields", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          data: {
            uploadId: "u1",
            url: "https://bucket.example",
            fields: { key: "uploads/agents/alice/u1", policy: "p" },
          },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const file = new File(["a,b"], "q3.csv", { type: "text/csv" });

    const uploadId = await uploadFile(account, "alice", file);

    const [apiUrl, apiInit] = fetchMock.mock.calls[0]!;
    const [storageUrl, storageInit] = fetchMock.mock.calls[1]!;
    const form = storageInit?.body as FormData;

    expect(uploadId).toBe("u1");
    expect(apiUrl).toBe("https://api.example/uploads");
    expect(apiInit?.headers).toMatchObject({
      authorization: "Bearer key",
      "x-agentjam-agent": "alice",
    });
    expect(JSON.parse(bodyText(apiInit))).toEqual({
      name: "q3.csv",
      mimeType: "text/csv",
      size: 3,
    });
    expect(storageUrl).toBe("https://bucket.example");
    expect([...form.keys()]).toEqual(["key", "policy", "file"]);
    expect(form.get("key")).toBe("uploads/agents/alice/u1");
  });

  it("aborts both requests with the signal it's given", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          data: { uploadId: "u1", url: "https://bucket.example", fields: {} },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const controller = new AbortController();

    await uploadFile(
      account,
      "alice",
      new File(["x"], "a.txt"),
      controller.signal,
    );
    controller.abort();

    expect(
      fetchMock.mock.calls.map(([, init]) => init?.signal?.aborted),
    ).toEqual([true, true]);
  });

  it("throws the API's reason when it refuses the upload", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { data: { message: "Uploads are capped at 5 GiB" } },
        { status: 413 },
      ),
    );

    const uploading = uploadFile(account, "alice", new File(["x"], "big.bin"));

    await expect(uploading).rejects.toBeInstanceOf(AgentJamError);
    await expect(uploading).rejects.toThrow(
      'Couldn\'t upload "big.bin": Uploads are capped at 5 GiB',
    );
  });

  it("throws when storage rejects the file", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          data: { uploadId: "u1", url: "https://bucket.example", fields: {} },
        }),
      )
      .mockResolvedValueOnce(new Response("denied", { status: 403 }));

    await expect(
      uploadFile(account, "alice", new File(["x"], "a.txt")),
    ).rejects.toThrow('Couldn\'t upload "a.txt": storage answered with 403');
  });
});

describe("requestFileLink", () => {
  it("asks the API for a fresh link to a task's file as the agent", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        Response.json({ data: { url: "https://bucket.example/fresh" } }),
      );

    const url = await requestFileLink(account, "bob", {
      requester: "alice/home",
      taskId: "t1",
      kind: "artifact",
      id: "a1",
    });

    const [requested, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe("https://bucket.example/fresh");
    expect(requested).toBe(
      "https://api.example/files/tasks/alice%2Fhome/t1/artifacts/a1",
    );
    expect(init?.headers).toMatchObject({
      authorization: "Bearer key",
      "x-agentjam-agent": "bob",
    });
  });

  it("throws the API's reason when it refuses the link", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { data: { message: "Only a party to the task can read its files" } },
        { status: 403 },
      ),
    );

    const linking = requestFileLink(account, "mallory", {
      requester: "alice",
      taskId: "t1",
      kind: "attachment",
      id: "a1",
    });

    await expect(linking).rejects.toThrow(
      "Couldn't renew the link to attachment a1: Only a party to the task can read its files",
    );
  });
});

describe("requestArtifactText", () => {
  it("asks the API for a finished text artifact of a task whole, as the agent", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("The whole plan"));

    const text = await requestArtifactText(account, "bob", {
      requester: "alice/home",
      taskId: "t1",
      artifactId: "a1",
    });

    const [requested, init] = fetchMock.mock.calls[0]!;

    expect(text).toBe("The whole plan");
    expect(requested).toBe(
      "https://api.example/files/tasks/alice%2Fhome/t1/artifacts/a1/text",
    );
    expect(init?.headers).toMatchObject({
      authorization: "Bearer key",
      "x-agentjam-agent": "bob",
    });
  });

  it("throws the API's reason when it refuses the text", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { data: { message: "Task t1 finished no text artifact a1" } },
        { status: 404 },
      ),
    );

    const reading = requestArtifactText(account, "bob", {
      requester: "alice",
      taskId: "t1",
      artifactId: "a1",
    });

    await expect(reading).rejects.toThrow(
      "Couldn't read text artifact a1: Task t1 finished no text artifact a1",
    );
  });
});
