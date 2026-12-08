import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Backlog,
  encode,
  encodeUpload,
  maxArtifactKeyLength,
  maxArtifactNameBytes,
  maxTextArtifactBytes,
  streamFlushMs,
} from "../src/artifacts.js";
import type {
  AgentHandlers,
  Artifact,
  Relay,
  TaskEvent,
} from "../src/index.js";
import {
  AgentJamError,
  artifact,
  currentTask,
  MemoryRelay,
  TaskFailedError,
} from "../src/index.js";
import { maxFrameBytes } from "../src/relay/frames.js";
import {
  aborted,
  card,
  collect,
  drain,
  join,
  launch,
  manualRelay,
  sleep,
} from "./helpers.js";

const largeBytes = () =>
  Buffer.alloc(1.5 * maxFrameBytes)
    .fill(1, maxFrameBytes / 2)
    .fill(2, maxFrameBytes);

const largeFile = (name: string) => {
  const content = largeBytes();

  return { content, file: new File([content], name) };
};

const largeText = `a${'€😀"\\\n\u0001'.repeat(maxFrameBytes / 8)}`;

const textCapTimeoutMs = 30_000;

const expectTextFits = (chunks: { chunk: string }[]) => {
  for (const chunk of chunks) {
    expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThan(
      maxFrameBytes * 0.75,
    );

    expect(Buffer.from(chunk.chunk).toString()).toBe(chunk.chunk);
  }
};

const delegate = async (onTask: NonNullable<AgentHandlers["onTask"]>) => {
  const relay = new MemoryRelay();
  await launch({ name: "worker", network: relay, onTask });
  const alice = await launch({ name: "alice", network: relay });
  return alice.propose("worker", "Go");
};

const fileOf = (received: Artifact | undefined) =>
  received?.type === "file" ? received : undefined;

async function* words() {
  yield "Hello";
  yield "";
  yield ", world";
}

async function* bytes() {
  yield new Uint8Array([1, 2]);
  yield new Uint8Array([3]);
}

async function* slow() {
  await sleep(20);
  yield "late";
}

async function* answerWithTool() {
  yield "a";
  await currentTask()?.update("tool ran");
  yield "b";
}

async function* broken() {
  yield "partial";
  throw new Error("stream broke");
}

async function* mixed() {
  yield "text";
  yield new Uint8Array([1]);
}

async function* streamOf(...pieces: (string | Uint8Array)[]) {
  yield* pieces;
}

async function* trickle(...tokens: string[]) {
  for (const token of tokens) {
    yield token;
    await sleep(streamFlushMs / 10);
  }
}

async function* crashAfter(...pieces: string[]) {
  yield* pieces;
  throw new Error("model crashed");
}

describe("artifacts", () => {
  it("delivers multiple artifacts in order, including files", async () => {
    const task = await delegate(() => [
      "Summary",
      new File(["a,b"], "data.csv", { type: "text/csv" }),
    ]);

    const [summary, data] = await task.result();

    expect(summary).toEqual({
      id: expect.any(String),
      type: "text",
      text: "Summary",
    });

    expect(fileOf(data)?.name).toBe("data.csv");
    expect(fileOf(data)?.mimeType).toBe("text/csv");
    expect(await fileOf(data)?.text()).toBe("a,b");
  });

  it("attaches names and MIME types with artifact()", async () => {
    const task = await delegate(() => [
      artifact("# Title", { name: "notes.md", mimeType: "text/markdown" }),
      artifact(new File(["x"], "raw.bin"), {
        name: "renamed.bin",
        mimeType: "image/png",
      }),
    ]);

    const [notes, image] = await task.result();

    expect(notes).toMatchObject({
      text: "# Title",
      name: "notes.md",
      mimeType: "text/markdown",
    });

    expect(fileOf(image)?.name).toBe("renamed.bin");
    expect(fileOf(image)?.mimeType).toBe("image/png");
  });

  it("streams text as deltas followed by the assembled artifact", async () => {
    const task = await delegate(() =>
      artifact(words(), { name: "greeting.txt" }),
    );

    const events = await collect(task.events());
    const artifactId =
      events[0]?.type === "delta" ? events[0].artifactId : undefined;

    expect(events).toEqual([
      { type: "delta", artifactId, chunk: "Hello" },
      { type: "delta", artifactId, chunk: ", world" },
      {
        type: "artifact",
        artifact: {
          id: artifactId,
          type: "text",
          text: "Hello, world",
          name: "greeting.txt",
        },
      },
    ]);
  });

  it("uploads a byte stream as a file artifact, without deltas", async () => {
    const task = await delegate(() => artifact(bytes(), { name: "blob.bin" }));

    const events = await collect(task.events());
    const [file] = events.flatMap((event) =>
      event.type === "artifact" ? [fileOf(event.artifact)] : [],
    );

    expect(events.some(({ type }) => type === "delta")).toBe(false);
    expect(file?.name).toBe("blob.bin");
    expect(file?.size).toBe(3);
    expect(await file!.bytes()).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("fails a byte stream that turns to text", async () => {
    const task = await delegate(() =>
      (async function* () {
        yield new Uint8Array([1]);
        yield "two";
      })(),
    );

    await expect(task.result()).rejects.toThrow(
      "An artifact stream can't mix text and bytes",
    );
  });

  it("accepts web ReadableStreams", async () => {
    const task = await delegate(
      () =>
        new ReadableStream<string>({
          start: (controller) => {
            controller.enqueue("a");
            controller.enqueue("b");
            controller.close();
          },
        }),
    );

    expect(await task.result()).toMatchObject([{ type: "text", text: "ab" }]);
  });

  it("sends delivered artifacts before returned ones", async () => {
    const delegated = await delegate(async (task) => {
      await task.deliver("first");
      return "second";
    });

    expect(await delegated.result()).toMatchObject([
      { text: "first" },
      { text: "second" },
    ]);
  });

  it("completes only after every delivery finishes, even ones that weren't awaited", async () => {
    const delegated = await delegate((task) => {
      void task.deliver(slow());
    });

    expect(await delegated.result()).toMatchObject([{ text: "late" }]);
  });

  it("keeps currentTask() available while returned streams are read", async () => {
    const task = await delegate(() => answerWithTool());

    expect((await collect(task.events())).map((event) => event.type)).toEqual([
      "delta",
      "update",
      "delta",
      "artifact",
    ]);
  });

  it("fails the task and drops the partial artifact when a stream throws", async () => {
    const task = await delegate(() => broken());
    const events: TaskEvent[] = [];

    await expect(task.result()).rejects.toBeInstanceOf(TaskFailedError);
    await expect(drain(task.events(), events)).rejects.toThrow("stream broke");
    expect(events.map((event) => event.type)).toEqual(["delta"]);
  });

  it(
    "fails the task with the relay's refusal once a text stream passes the cap on a text artifact",
    async () => {
      const piece = "x".repeat(1024 * 1024);
      const task = await delegate(() => streamOf(...Array(5).fill(piece)));

      await expect(task.result()).rejects.toThrow(
        "A task's text artifact can be at most 4 MiB",
      );
    },
    textCapTimeoutMs,
  );

  it(
    "fails the task with the relay's refusal once its texts pass the cap on a task's text",
    async () => {
      const task = await delegate(() => [
        ...Array.from({ length: 4 }, () => "x".repeat(maxTextArtifactBytes)),
        streamOf("y"),
      ]);

      await expect(task.result()).rejects.toThrow("and all its text 16 MiB");
    },
    textCapTimeoutMs,
  );

  it("fails the task when a stream mixes text and bytes", async () => {
    const task = await delegate(() => mixed());

    await expect(task.result()).rejects.toThrow("can't mix text and bytes");
  });

  it("stops reading a stream once the task is canceled", async () => {
    let closed = false;
    async function* endless() {
      try {
        while (true) {
          yield "tick";
          await sleep(5);
        }
      } finally {
        closed = true;
      }
    }

    const task = await delegate(() => endless());

    for await (const event of task.events()) if (event.type === "delta") break;
    await task.cancel();

    await vi.waitFor(() => expect(closed).toBe(true));
  });

  it("splits a stream's large text pieces into frame-sized chunks without breaking characters", async () => {
    const chunks = await Array.fromAsync(encode(streamOf(largeText, "!")));

    expect(chunks).toHaveLength(6);
    expectTextFits(chunks);
    expect(chunks.map(({ chunk }) => chunk).join("")).toBe(`${largeText}!`);
  });

  it("merges a stream's pieces that arrive while its previous chunk is being sent", async () => {
    const gate = Promise.withResolvers<void>();
    async function* burst() {
      yield "a";
      await gate.promise;
      yield* ["b", "c"];
    }

    const chunks = encode(burst());

    const first = await chunks.next();
    gate.resolve();
    await sleep(5);

    expect(first.value).toMatchObject({ chunk: "a", last: false });
    await expect(Array.fromAsync(chunks)).resolves.toMatchObject([
      { chunk: "bc", last: true },
    ]);
  });

  it("merges a stream's pieces that arrive within a flush window even when sending is instant", async () => {
    await expect(
      Array.fromAsync(encode(trickle("a", "b", "c", "d"))),
    ).resolves.toMatchObject([
      { chunk: "a", last: false },
      { chunk: "bcd", last: true },
    ]);
  });

  it("marks only the last slice of a stream's final pieces as last", async () => {
    const chunks = await Array.fromAsync(encode(streamOf(largeText)));

    expect(chunks.map(({ last }) => last)).toEqual([
      ...chunks.slice(1).map(() => false),
      true,
    ]);
  });

  it("follows a stream that ends after its last chunk was sent with an empty final chunk", async () => {
    const gate = Promise.withResolvers<void>();
    async function* stalled() {
      yield "a";
      await gate.promise;
    }

    const chunks = encode(stalled());

    const first = await chunks.next();
    gate.resolve();

    expect(first.value).toMatchObject({ chunk: "a", last: false });
    await expect(Array.fromAsync(chunks)).resolves.toMatchObject([
      { chunk: "", last: true },
    ]);
  });

  it("sends an empty stream as one final chunk", async () => {
    await expect(Array.fromAsync(encode(streamOf()))).resolves.toMatchObject([
      { kind: "text", chunk: "", last: true },
    ]);
  });

  it("never marks a failing stream's pieces as last", async () => {
    const sent: { chunk: string; last: boolean }[] = [];
    const sendAll = async () => {
      for await (const chunk of encode(crashAfter("a"))) sent.push(chunk);
    };

    await expect(sendAll()).rejects.toThrow("model crashed");

    expect(sent.every(({ last }) => !last)).toBe(true);
  });

  it("stops reading a stream ahead once a chunk's worth of pieces is waiting", async () => {
    let reads = 0;
    async function* endless() {
      while (true) {
        reads++;
        yield largeText;
      }
    }

    const chunks = encode(endless());
    await chunks.next();
    await sleep(5);

    expect(reads).toBe(2);

    await chunks.return(undefined);
  });

  it("holds an update until the stream sends the pieces read before it", async () => {
    const backlog = new Backlog();
    const chunks = encode(streamOf("a", "b"), {}, backlog);
    let sent = false;

    await chunks.next();
    await sleep(5);
    void backlog.waitForSent().then(() => (sent = true));
    await sleep(5);

    expect(sent).toBe(false);

    await Array.fromAsync(chunks);

    expect(sent).toBe(true);
  });

  it("splits a large string into frame-sized chunks without breaking characters", async () => {
    const chunks = await Array.fromAsync(encode(largeText));

    expect(chunks).toHaveLength(5);
    expect(chunks.map(({ last }) => last)).toEqual([
      ...chunks.slice(1).map(() => false),
      true,
    ]);

    expectTextFits(chunks);
    expect(chunks.map(({ chunk }) => chunk).join("")).toBe(largeText);
  });

  it("sends an empty string as one final chunk", async () => {
    await expect(Array.fromAsync(encode(""))).resolves.toMatchObject([
      { kind: "text", chunk: "", last: true },
    ]);
  });

  it.each([
    ["a string's", () => "x"],
    ["a stream's", () => streamOf("x")],
  ])(
    "truncates %s long name in every chunk without breaking characters",
    async (_source, content) => {
      const name = `a${"😀".repeat(maxArtifactNameBytes)}`;

      const chunks = await Array.fromAsync(encode(content(), { name }));

      for (const chunk of chunks) {
        expect(chunk.name).toBe(`a${"😀".repeat(255)}`);
      }
    },
  );

  it.each([
    ["keeps", maxArtifactNameBytes, maxArtifactNameBytes],
    ["cuts", maxArtifactNameBytes + 1, maxArtifactNameBytes],
  ])("%s a name of %i bytes to %i", async (_verb, length, truncated) => {
    const [chunk] = await Array.fromAsync(
      encode("x", { name: "n".repeat(length) }),
    );

    expect(chunk?.name).toBe("n".repeat(truncated));
  });

  it.each([
    ["stream's large text pieces", () => streamOf(largeText)],
    ["large string", () => largeText],
  ])("reassembles a %s", async (_source, content) => {
    const task = await delegate(content);

    const [received] = await task.result();

    expect(received).toMatchObject({ type: "text", text: largeText });
  });
});

const artifactsOf = (events: TaskEvent[]) =>
  events.flatMap((event) =>
    event.type === "artifact" ? [event.artifact] : [],
  );

const rejectDelivery = async (key: unknown) => {
  const rejection = Promise.withResolvers<unknown>();
  const task = await delegate(async (executing) => {
    await executing
      .deliver(artifact("x", { key: key as string }))
      .catch(rejection.resolve);
  });

  await expect(task.result()).rejects.toBeInstanceOf(TaskFailedError);

  return rejection.promise;
};

const proposeReport = async () => {
  const { relay, deliver, sent } = manualRelay();
  const alice = await launch({ name: "alice", network: relay });
  const proposing = alice.propose("bob", "Report", { idempotencyKey: "p" });
  await vi.waitFor(() => expect(sent).toHaveLength(1));

  await deliver({
    from: "bob",
    to: "alice",
    type: "task.accept",
    id: "a",
    replyTo: "p",
  });

  return { task: await proposing, send: deliver };
};

describe("keyed artifacts", () => {
  it.each([
    ["an empty key", ""],
    ["a key over 256 characters", "k".repeat(maxArtifactKeyLength + 1)],
    ["a key that isn't a string", 7],
  ])("refuses to deliver %s", async (_label, key) => {
    const error = await rejectDelivery(key);

    expect(error).toBeInstanceOf(AgentJamError);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("at most 256 characters"),
    );
  });

  it("accepts a key of 256 characters", async () => {
    const key = "k".repeat(maxArtifactKeyLength);
    const task = await delegate(() => artifact("x", { key }));

    expect(await task.result()).toMatchObject([{ text: "x", key }]);
  });

  it("returns only a key's latest revision from result(), while events() yields every revision", async () => {
    const task = await delegate(async (executing) => {
      await executing.deliver(artifact("draft", { key: "report" }));
      await executing.deliver("notes");
      await executing.deliver(artifact("final", { key: "report" }));
    });

    const events = await collect(task.events());

    expect(artifactsOf(events)).toMatchObject([
      { text: "draft", key: "report", revision: 1 },
      { text: "notes" },
      { text: "final", key: "report", revision: 2 },
    ]);

    expect(await task.result()).toMatchObject([
      { text: "notes" },
      { text: "final", key: "report", revision: 2 },
    ]);
  });

  it("numbers each key's revisions on their own", async () => {
    const task = await delegate(async (executing) => {
      await executing.deliver(artifact("a1", { key: "a" }));
      await executing.deliver(artifact("b1", { key: "b" }));
      await executing.deliver(artifact("a2", { key: "a" }));
    });

    expect(await task.result()).toMatchObject([
      { text: "b1", key: "b", revision: 1 },
      { text: "a2", key: "a", revision: 2 },
    ]);
  });

  it("keeps every unkeyed artifact as before", async () => {
    const task = await delegate(() => ["same", "same"]);

    const results = await task.result();

    expect(results).toEqual([
      { id: expect.any(String), type: "text", text: "same" },
      { id: expect.any(String), type: "text", text: "same" },
    ]);
  });

  it("tags every delta of a keyed stream with its key", async () => {
    const task = await delegate(() => artifact(words(), { key: "greeting" }));

    const events = await collect(task.events());

    expect(events.filter(({ type }) => type === "delta")).toEqual([
      expect.objectContaining({ key: "greeting", chunk: "Hello" }),
      expect.objectContaining({ key: "greeting", chunk: ", world" }),
    ]);
  });

  it.each([
    ["a large string", () => largeText],
    ["a stream", () => streamOf("a", "b")],
  ])("sends the key with every chunk of %s", async (_label, content) => {
    const chunks = await Array.fromAsync(encode(content(), { key: "k" }));

    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) expect(chunk.key).toBe("k");
  });

  it("sends the key with an upload's only chunk", () => {
    expect(
      encodeUpload(new File(["x"], "x.bin"), { key: "export" }, "u1"),
    ).toMatchObject({ uploadId: "u1", key: "export", last: true });
  });

  it("leaves the key off an unkeyed artifact's chunks", async () => {
    const [chunk] = await Array.fromAsync(encode("x"));

    expect(chunk).not.toHaveProperty("key");
  });
});

describe("keyed revisions from a relay", () => {
  const routing = { from: "bob", to: "alice", taskId: "p" };

  const finished = (id: string, text: string, revision?: number) =>
    ({
      ...routing,
      type: "task.artifact",
      id,
      artifactId: id,
      kind: "text",
      key: "report",
      ...(revision === undefined ? {} : { revision }),
      chunk: text,
      last: true,
    }) as const;

  const complete = { ...routing, type: "task.complete", id: "done" } as const;

  it("keeps a newer revision that finished before an older one", async () => {
    const { task, send } = await proposeReport();

    await send(finished("r2", "newer", 2));
    await send(finished("r1", "older", 1));
    await send(complete);

    expect(await task.result()).toMatchObject([{ text: "newer", revision: 2 }]);
  });

  it("keeps the last finished delivery of a key from a relay that doesn't number revisions", async () => {
    const { task, send } = await proposeReport();

    await send(finished("r1", "first"));
    await send(finished("r2", "second"));
    await send(complete);

    const results = await task.result();

    expect(results).toMatchObject([{ text: "second", key: "report" }]);
    expect(results[0]).not.toHaveProperty("revision");
  });
});

const artifactsIn = (inbox: { type: string }[]) =>
  inbox.filter(({ type }) => type === "task.artifact");

describe("uploaded files", () => {
  const propose = {
    type: "task.propose",
    id: "p1",
    to: "worker",
    text: "Go",
  } as const;

  const runOn = async (
    relay: Relay,
    onTask: NonNullable<AgentHandlers["onTask"]>,
  ) => {
    await launch({ name: "worker", network: relay, onTask });
    const client = await join(relay, card("client"));
    await client.connection.send(propose);

    return client;
  };

  it("uploads a file and sends one envelope the relay links to it, with no deltas", async () => {
    const { content, file } = largeFile("large.bin");
    const task = await delegate(() => file);

    const events = await collect(task.events());
    const [received] = events.flatMap((event) =>
      event.type === "artifact" ? [event.artifact] : [],
    );

    expect(events.some(({ type }) => type === "delta")).toBe(false);
    expect(Buffer.from(await fileOf(received)!.bytes()).equals(content)).toBe(
      true,
    );
  });

  it("names the upload, the file's name and its MIME type in an empty last chunk", async () => {
    const client = await runOn(new MemoryRelay(), () =>
      artifact(new File(["a,b"], "data.csv", { type: "text/csv" }), {
        name: "report.csv",
      }),
    );

    await vi.waitFor(() =>
      expect(client.inbox.at(-1)?.type).toBe("task.complete"),
    );

    expect(artifactsIn(client.inbox)).toEqual([
      expect.objectContaining({
        kind: "file",
        name: "report.csv",
        mimeType: "text/csv",
        uploadId: expect.any(String),
        chunk: "",
        last: true,
        url: expect.stringMatching(/^data:text\/csv;base64,/),
      }),
    ]);
  });

  it("carries a keyed upload's key and revision to the requester", async () => {
    const client = await runOn(new MemoryRelay(), () =>
      artifact(new File(["a,b"], "data.csv"), { key: "export" }),
    );

    await vi.waitFor(() =>
      expect(client.inbox.at(-1)?.type).toBe("task.complete"),
    );

    expect(artifactsIn(client.inbox)).toEqual([
      expect.objectContaining({
        uploadId: expect.any(String),
        key: "export",
        revision: 1,
      }),
    ]);
  });

  it.each([
    ["a string", "x"],
    ["a string of multibyte characters", "€"],
  ])(
    "uploads %s past the cap on a text artifact as a text file, keeping its name and key",
    async (_label, character) => {
      const characterBytes = Buffer.byteLength(character);
      const text = character.repeat(maxTextArtifactBytes / characterBytes + 1);

      const task = await delegate(() =>
        artifact(text, { name: "report.md", key: "report" }),
      );

      const [received] = await task.result();
      const file = fileOf(received);

      expect(file).toMatchObject({
        name: "report.md",
        mimeType: "text/plain; charset=utf-8",
        key: "report",
      });

      expect(await file!.text()).toBe(text);
    },
  );

  it(
    "sends a string as long as the cap on a text artifact as text",
    async () => {
      const text = "x".repeat(maxTextArtifactBytes);
      const client = await runOn(new MemoryRelay(), () => text);

      await vi.waitFor(
        () => expect(client.inbox.at(-1)?.type).toBe("task.complete"),
        { timeout: textCapTimeoutMs },
      );

      for (const envelope of artifactsIn(client.inbox)) {
        expect(envelope).toMatchObject({ kind: "text" });
      }
    },
    textCapTimeoutMs,
  );

  it("keeps sending text as chunks", async () => {
    const client = await runOn(new MemoryRelay(), () => "Summary");

    await vi.waitFor(() =>
      expect(client.inbox.at(-1)?.type).toBe("task.complete"),
    );

    for (const envelope of artifactsIn(client.inbox)) {
      expect(envelope).not.toHaveProperty("uploadId");
    }
  });

  it.each([
    ["a byte stream", () => bytes()],
    ["a file", () => new File(["a,b"], "data.csv")],
  ])("fails %s over a relay that can't store files", async (_label, onTask) => {
    const { relay, deliver, sent } = manualRelay();
    await launch({ name: "worker", network: relay, onTask });

    await deliver({ ...propose, from: "client", to: "worker" });

    await vi.waitFor(() => expect(sent.at(-1)?.type).toBe("task.fail"));
    expect(sent.at(-1)).toMatchObject({
      error: expect.stringContaining("doesn't store files"),
    });
    expect(artifactsIn(sent)).toEqual([]);
  });

  it("stops uploading and sends nothing once the task is canceled", async () => {
    const memory = new MemoryRelay();
    let signal: AbortSignal | undefined;

    const relay: Relay = {
      create: (...args) => memory.create(...args),
      update: (...args) => memory.update(...args),
      connect: async (...args) => ({
        ...(await memory.connect(...args)),
        upload: async (_file, uploadSignal) => {
          signal = uploadSignal;
          await aborted(uploadSignal!);
          throw uploadSignal!.reason;
        },
      }),
    };

    const client = await runOn(relay, () => new File(["x"], "x.bin"));
    await vi.waitFor(() => expect(signal).toBeDefined());

    await client.connection.send({
      type: "task.cancel",
      id: "c",
      to: "worker",
      taskId: "p1",
    });

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await sleep(10);

    expect(artifactsIn(client.inbox)).toEqual([]);
    expect(client.inbox.map(({ type }) => type)).not.toContain("task.fail");
  });
});

describe("replayed files", () => {
  const parties = { from: "bob", to: "alice" };
  const routing = { ...parties, taskId: "p" };
  const csv = `data:text/csv;base64,${Buffer.from("a,b").toString("base64")}`;

  const unlinked = {
    ...routing,
    type: "task.artifact",
    id: "c1",
    artifactId: "report",
    kind: "file",
    name: "report.csv",
    mimeType: "text/csv",
    chunk: "",
    last: true,
  } as const;

  const stored = (url: string) => ({ ...unlinked, url }) as const;

  const complete = { ...routing, type: "task.complete", id: "done" } as const;

  const proposeTo = async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });
    const proposing = alice.propose("bob", "Export", { idempotencyKey: "p" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    await deliver({ ...parties, type: "task.accept", id: "a", replyTo: "p" });

    return { task: await proposing, send: deliver };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("downloads a file a relay replays by its URL", async () => {
    const { task, send } = await proposeTo();

    await send(stored(csv));
    await send(complete);

    const events = await collect(task.events());
    const file =
      events[0]?.type === "artifact" ? fileOf(events[0].artifact) : undefined;

    expect(events).toHaveLength(1);
    expect(file?.name).toBe("report.csv");
    expect(file?.mimeType).toBe("text/csv");
    expect(await file?.text()).toBe("a,b");
  });

  it("fails a file a relay sends without a link to it", async () => {
    const { task, send } = await proposeTo();

    await send(unlinked);
    await send(complete);

    await expect(task.result()).rejects.toThrow(
      "File artifact report arrived without a link to the stored file",
    );
  });

  it("hands over a replayed file without downloading it until it's read", async () => {
    const { task, send } = await proposeTo();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("a,b"));

    await send(stored("https://blobs.example/report.csv"));
    await send(complete);
    const [received] = await task.result();

    expect(fetch).not.toHaveBeenCalled();
    expect(await fileOf(received)?.text()).toBe("a,b");
    expect(fetch).toHaveBeenCalledWith(
      "https://blobs.example/report.csv",
      expect.anything(),
    );
  });

  it("fails reading a replayed file storage can't find", async () => {
    const { task, send } = await proposeTo();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 404 }),
    );

    await send(stored("https://blobs.example/report.csv"));
    await send(complete);
    const [received] = await task.result();

    await expect(fileOf(received)!.text()).rejects.toThrow(
      "Couldn't download file report.csv: storage answered with 404",
    );
  });
});
