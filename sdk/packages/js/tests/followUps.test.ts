import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  ConnectOptions,
  IncomingMessage,
  IncomingTask,
  Proposal,
  RecapOmission,
  RecappedArtifact,
  RemoteFile,
  ScheduleFollowUp,
  TaskRecapRef,
} from "../src/index.js";
import {
  accept,
  artifact,
  findRecappedFile,
  FollowUpFailedError,
  MemoryRelay,
} from "../src/index.js";
import {
  firstOf,
  flush,
  launch,
  type LaunchOptions,
  manualRelay,
} from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const draft = {
  name: "draft",
  description: "Draft a post",
  input: z.object({ topic: z.string() }),
};

const isFile = (recapped: RecappedArtifact): recapped is RemoteFile =>
  recapped.type === "file";

/** Connects "alice" and a "writer" that drafts a post and its notes, keeping each proposal and task it gets. */
const connectWriter = async () => {
  const network = new ScriptedRelay();
  const proposals: Proposal[] = [];
  const tasks: IncomingTask[] = [];
  const writer = await launch({
    name: "writer",
    network,
    skills: [draft],
    onProposal: (proposal) => {
      proposals.push(proposal);
      return accept();
    },
    onTask: async (task) => {
      tasks.push(task);
      await task.update("Outlining");

      return [
        artifact(`Post ${tasks.length}`, { key: "post" }),
        new File(["notes"], "notes.txt", { type: "text/plain" }),
      ];
    },
  });

  const alice = await launch({ name: "alice", network });

  return { network, writer, alice, proposals, tasks };
};

/** A recap of a drafted post with its notes, as a relay keeps it. */
const recapOf = (taskId: string): TaskRecapRef => ({
  taskId,
  requester: "alice",
  text: "Draft a post",
  skill: "draft",
  input: { topic: "otters" },
  attachments: [],
  status: "completed",
  updates: ["Outlining"],
  artifacts: [
    {
      artifactId: "notes",
      kind: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      url: `data:text/plain;base64,${btoa("notes")}`,
      size: 5,
    },
    { artifactId: "post", kind: "text", key: "post", text: "Post 1" },
  ],
  history: [],
  createdAt: "2026-01-05T08:00:00.000Z",
  endedAt: "2026-01-05T08:01:00.000Z",
});

const daily = { expression: "0 9 * * *" };

const then: ScheduleFollowUp = {
  when: { condition: "it found a bug" },
  to: "carol",
  skill: "triage",
  text: "File the bug",
};

const followUpOf = (fields = {}) =>
  ({
    type: "schedule.followup",
    id: "s1:1:then:notice",
    from: "carol",
    to: "alice",
    scheduleId: "s1",
    runId: "s1:1",
    skill: "triage",
    taskId: "s1:1:then",
    ...fields,
  }) as const;

const completed = {
  type: "task.complete",
  id: "s1:1:then:complete",
  from: "carol",
  to: "alice",
  taskId: "s1:1:then",
} as const;

const scheduleWithFollowUp = async (
  options: Omit<LaunchOptions, "name" | "network"> = {},
) => {
  const { relay, deliver, sent } = manualRelay();
  const agent = await launch({ name: "alice", network: relay, ...options });

  const scheduled = agent.schedule("scanner", "Scan the repo", {
    skill: "scan",
    cron: daily,
    then,
    idempotencyKey: "s1",
  });

  await vi.waitFor(() => expect(sent).toHaveLength(1));

  await deliver({
    type: "task.accept",
    id: "s1:accept",
    from: "scanner",
    to: "alice",
    replyTo: "s1",
  });

  return { schedule: await scheduled, deliver, sent };
};

describe("follow-ups", () => {
  it("give the executor the relay's recap of the task they follow", async () => {
    const { network, alice, proposals, tasks } = await connectWriter();
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    network.recapNext(recapOf(first.id));
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();

    const previous = tasks[1]!.previous!;
    const notes = previous.artifacts.find(isFile)!;

    expect(tasks[0]!.previous).toBeUndefined();
    expect(proposals[1]).toMatchObject({
      follows: first.id,
      previous: { id: first.id, text: "Draft a post" },
    });
    expect(previous).toMatchObject({
      id: first.id,
      requester: "alice",
      skill: "draft",
      input: { topic: "otters" },
      status: "completed",
      updates: ["Outlining"],
      createdAt: new Date("2026-01-05T08:00:00.000Z"),
      endedAt: new Date("2026-01-05T08:01:00.000Z"),
    });
    expect(previous.artifacts).toMatchObject([
      { type: "file", name: "notes.txt", mimeType: "text/plain" },
      { type: "text", text: "Post 1", key: "post" },
    ]);
    await expect(notes.text()).resolves.toBe("notes");
  });

  it("get a MemoryRelay's own recap of the task they follow, where its chain starts", async () => {
    const { alice, tasks } = await connectWriter();
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();
    const third = await alice.propose("writer", "Shorter still", {
      ...options,
      follows: second.id,
    });
    await third.result();

    const previous = tasks[1]!.previous!;
    const notes = previous.artifacts.find(isFile)!;

    expect(previous).toMatchObject({
      id: first.id,
      requester: "alice",
      text: "Draft a post",
      skill: "draft",
      input: { topic: "otters" },
      status: "completed",
      updates: ["Outlining"],
    });
    expect(previous.artifacts).toMatchObject([
      { type: "file", name: "notes.txt", mimeType: "text/plain" },
      { type: "text", text: "Post 1", key: "post" },
    ]);
    expect(tasks[2]!.previous!.followUp).toEqual({
      previous: first.id,
      root: first.id,
      round: 1,
    });
    await expect(notes.text()).resolves.toBe("notes");
  });

  it("from a MemoryRelay merge the input fields they name over their earlier task's input", async () => {
    const network = new MemoryRelay();
    const inputs: unknown[] = [];
    await launch({
      name: "writer",
      network,
      skills: [
        { ...draft, input: z.object({ topic: z.string(), tone: z.string() }) },
      ],
      onTask: (task) => {
        inputs.push(task.input);

        return "Post";
      },
    });
    const alice = await launch({ name: "alice", network });

    const first = await alice.propose("writer", "Draft a post", {
      skill: "draft",
      input: { topic: "otters", tone: "formal" },
    });
    await first.result();
    const second = await alice.propose("writer", "Make it casual", {
      skill: "draft",
      input: { tone: "casual" },
      follows: first.id,
    });
    await second.result();
    const third = await alice.propose("writer", "Make it shorter", {
      skill: "draft",
      follows: second.id,
    });
    await third.result();

    expect(inputs).toEqual([
      { topic: "otters", tone: "formal" },
      { topic: "otters", tone: "casual" },
      { topic: "otters", tone: "casual" },
    ]);
  });

  it("know their chain's first task as task.chain.root, as does the task that starts it", async () => {
    const { alice, tasks } = await connectWriter();
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();
    const third = await alice.propose("writer", "Shorter still", {
      ...options,
      follows: second.id,
    });
    await third.result();

    expect(tasks.map(({ chain }) => chain.root)).toEqual([
      first.id,
      first.id,
      first.id,
    ]);
  });
});

describe("recaps", () => {
  it("carry what the relay's recap left out to the proposal and the task, or nothing when it doesn't say", async () => {
    const { network, alice, proposals, tasks } = await connectWriter();
    const options = { skill: "draft", input: { topic: "otters" } };
    const omitted: RecapOmission[] = [
      { kind: "artifact", name: "bundle.json", count: 2 },
      { kind: "message_file", name: "brief.pdf", count: 1 },
    ];

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    network.recapNext({ ...recapOf(first.id), omitted });
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();
    network.recapNext(recapOf(second.id));
    const third = await alice.propose("writer", "Shorter still", {
      ...options,
      follows: second.id,
    });
    await third.result();

    expect(proposals[1]!.previous!.omitted).toEqual(omitted);
    expect(tasks[1]!.previous!.omitted).toEqual(omitted);
    expect(tasks[2]!.previous!.omitted).toEqual([]);
  });

  it("find a file the earlier task produced by its name with findRecappedFile()", async () => {
    const { network, alice, tasks } = await connectWriter();
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    network.recapNext(recapOf(first.id));
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();

    const notes = findRecappedFile(tasks[1]!.previous, "notes.txt");

    expect(notes).toMatchObject({ type: "file", name: "notes.txt" });
    expect(findRecappedFile(tasks[1]!.previous, "post")).toBeUndefined();
    expect(findRecappedFile(tasks[0]!.previous, "notes.txt")).toBeUndefined();
    await expect(notes!.text()).resolves.toBe("notes");
  });

  it("from a MemoryRelay keep the latest 20 updates and artifacts and preview long texts, listing what they left out", async () => {
    const network = new MemoryRelay();
    const tasks: IncomingTask[] = [];
    await launch({
      name: "writer",
      network,
      skills: [draft],
      onTask: async (task) => {
        tasks.push(task);
        for (let step = 1; step <= 23; step++)
          await task.update(`Step ${step}`);

        return [
          artifact("First note", { name: "first.txt" }),
          ...Array.from({ length: 19 }, (_, index) =>
            artifact(`Note ${index}`, { name: `note-${index}.txt` }),
          ),
          artifact("Outline", { key: "post", name: "post.md" }),
          artifact("Draft", { key: "post", name: "post.md" }),
          artifact("x".repeat(20_001), { key: "post", name: "post.md" }),
        ];
      },
    });
    const alice = await launch({ name: "alice", network });
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();

    const previous = tasks[1]!.previous!;

    expect(previous.updates).toEqual(
      Array.from({ length: 20 }, (_, index) => `Step ${index + 4}`),
    );
    expect(previous.artifacts).toHaveLength(20);
    expect(previous.artifacts[0]).toMatchObject({
      name: "post.md",
      text: "x".repeat(2_000),
      length: 20_001,
      truncated: true,
    });
    expect(previous.artifacts.at(-1)).toMatchObject({ name: "note-0.txt" });
    expect(previous.omitted).toEqual([
      { kind: "artifact", name: "post.md", count: 2 },
      { kind: "artifact", name: "first.txt", count: 1 },
      { kind: "update", count: 3 },
    ]);
  });

  it("from a MemoryRelay keep each keyed update's latest revision where it first appeared, prefixed with its group", async () => {
    const network = new MemoryRelay();
    const tasks: IncomingTask[] = [];
    await launch({
      name: "writer",
      network,
      skills: [draft],
      onTask: async (task) => {
        tasks.push(task);
        const outline = await task.update("Outlining", { status: "working" });
        await task.update("Checking facts", { group: "fact-checker" });
        await outline.complete("Outlined");
      },
    });
    const alice = await launch({ name: "alice", network });
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();

    expect(tasks[1]!.previous!.updates).toEqual([
      "Outlined",
      "fact-checker: Checking facts",
    ]);
  });

  it("from a MemoryRelay mark a long text they cut short as truncated, without listing it as left out", async () => {
    const network = new MemoryRelay();
    const tasks: IncomingTask[] = [];
    await launch({
      name: "writer",
      network,
      skills: [draft],
      onTask: (task) => {
        tasks.push(task);

        return "x".repeat(20_001);
      },
    });
    const alice = await launch({ name: "alice", network });
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();

    expect(tasks[1]!.previous!.artifacts).toMatchObject([{ truncated: true }]);
    expect(tasks[1]!.previous!.omitted).toEqual([]);
  });
});

/** Has "writer" deliver `outputs` to a task, then recaps that task to a follow-up of it and returns the recap. */
const recapOutputs = async (outputs: string[]) => {
  const network = new MemoryRelay();
  const tasks: IncomingTask[] = [];
  await launch({
    name: "writer",
    network,
    skills: [draft],
    onTask: (task) => {
      tasks.push(task);

      return outputs.map((text, index) =>
        artifact(text, { name: `part-${index}.md` }),
      );
    },
  });

  const alice = await launch({ name: "alice", network });
  const options = { skill: "draft", input: { topic: "otters" } };

  const first = await alice.propose("writer", "Draft a post", options);
  await first.result();
  const second = await alice.propose("writer", "Make it shorter", {
    ...options,
    follows: first.id,
  });
  await second.result();

  return tasks[1]!.previous!;
};

const describeText = (recapped: RecappedArtifact | undefined) =>
  recapped?.type === "text"
    ? [recapped.name, recapped.text.length, recapped.truncated ?? false]
    : undefined;

describe("recapped texts", () => {
  it("from a MemoryRelay keep texts of up to 20,000 characters whole within 100,000 in all, newest first, previewing the rest", async () => {
    const previous = await recapOutputs(
      Array.from({ length: 6 }, () => "x".repeat(20_000)),
    );

    expect(previous.artifacts.map(describeText)).toEqual([
      ["part-5.md", 20_000, false],
      ["part-4.md", 20_000, false],
      ["part-3.md", 20_000, false],
      ["part-2.md", 20_000, false],
      ["part-1.md", 20_000, false],
      ["part-0.md", 2_000, true],
    ]);

    expect(previous.artifacts[5]).toMatchObject({ length: 20_000 });
  });

  it("from a MemoryRelay count characters rather than UTF-16 code units", async () => {
    const text = "😀".repeat(20_001);
    const [recapped] = (await recapOutputs([text])).artifacts;

    expect(recapped).toMatchObject({
      text: "😀".repeat(2_000),
      length: 20_001,
      truncated: true,
    });
  });

  it("read a text cut short whole with read()", async () => {
    const text = `${"😀".repeat(20_001)}!`;
    const [recapped] = (await recapOutputs([text])).artifacts;

    expect(recapped?.type).toBe("text");
    await expect(
      recapped?.type === "text" ? recapped.read() : undefined,
    ).resolves.toBe(text);
  });

  it("read a text kept whole with read() without asking the relay", async () => {
    const { network, alice, tasks } = await connectWriter();
    const options = { skill: "draft", input: { topic: "otters" } };

    const first = await alice.propose("writer", "Draft a post", options);
    await first.result();
    network.recapNext(recapOf(first.id));
    const second = await alice.propose("writer", "Make it shorter", {
      ...options,
      follows: first.id,
    });
    await second.result();

    const post = tasks[1]!.previous!.artifacts.find(
      (recapped) => recapped.type === "text",
    );

    await expect(post?.type === "text" ? post.read() : undefined).resolves.toBe(
      "Post 1",
    );
  });

  it("fail read() of a text cut short when the relay can't read texts", async () => {
    const { relay, deliver } = manualRelay();
    const tasks: IncomingTask[] = [];
    await launch({
      name: "writer",
      network: relay,
      onTask: (task) => {
        tasks.push(task);

        return "Shorter";
      },
    });

    await deliver({
      type: "task.propose",
      id: "t2",
      from: "alice",
      to: "writer",
      text: "Make it shorter",
      previous: {
        ...recapOf("t1"),
        artifacts: [
          {
            artifactId: "post",
            kind: "text",
            text: "Pos",
            length: 6,
            truncated: true,
          },
        ],
      },
    });

    await vi.waitFor(() => expect(tasks).toHaveLength(1));
    const [post] = tasks[0]!.previous!.artifacts;

    expect(post).toMatchObject({ text: "Pos", length: 6, truncated: true });
    await expect(
      post?.type === "text" ? post.read() : undefined,
    ).rejects.toThrow("The relay can't read text artifact post whole");
  });
});

describe("messages about a task", () => {
  it("carry the relay's recap of it to its executor", async () => {
    const network = new ScriptedRelay();
    const onMessage = vi.fn<(message: IncomingMessage) => string>(
      () => "Noted",
    );
    await launch({ name: "writer", network, onTask: () => "Post", onMessage });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("writer", "Draft a post");
    await task.result();
    network.recapNext(recapOf(task.id));
    await alice.send("writer", "Why so long?", { taskId: task.id });

    expect(onMessage.mock.calls[0]![0].task).toMatchObject({
      id: task.id,
      status: "completed",
      artifacts: [{ type: "file" }, { type: "text", text: "Post 1" }],
    });
  });
});

describe("schedule follow-ups", () => {
  it("are proposed along with the schedule", async () => {
    const { sent } = await scheduleWithFollowUp();

    expect(sent[0]).toMatchObject({
      type: "task.propose",
      id: "s1",
      to: "scanner",
      cron: daily,
      then,
    });
  });

  it("are streamed by the schedule once the relay proposes one, and report their outcome", async () => {
    const { schedule, deliver } = await scheduleWithFollowUp();
    const read = firstOf(schedule.followUps());

    await flush();
    await deliver(followUpOf());
    const followUp = await read;

    expect(followUp).toMatchObject({ id: "s1:1:then", to: "carol" });

    await deliver(completed);

    await expect(followUp?.result()).resolves.toEqual([]);
  });

  it("are held for the schedule until the code awaiting it can read them", async () => {
    const onFollowUp = vi.fn<NonNullable<ConnectOptions["onFollowUp"]>>();
    const { schedule, deliver } = await scheduleWithFollowUp({ onFollowUp });

    await deliver(followUpOf());
    const followUp = await firstOf(schedule.followUps());

    expect(followUp).toMatchObject({ id: "s1:1:then" });
    expect(onFollowUp).not.toHaveBeenCalled();
  });

  it("are tracked, so their progress is never canceled as unknown", async () => {
    const { deliver, sent } = await scheduleWithFollowUp();

    await deliver(followUpOf());

    await deliver({
      type: "task.update",
      id: "u1",
      from: "carol",
      to: "alice",
      taskId: "s1:1:then",
      text: "Filing it",
    });

    expect(sent).not.toContainEqual(
      expect.objectContaining({ type: "task.cancel" }),
    );
  });

  it("go to onFollowUp when no schedule in this process follows them", async () => {
    const { relay, deliver } = manualRelay();
    const onFollowUp = vi.fn<NonNullable<ConnectOptions["onFollowUp"]>>();
    await launch({ name: "alice", network: relay, onFollowUp });

    await deliver(followUpOf());

    expect(onFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s1:1:then", to: "carol" }),
      expect.anything(),
    );
  });

  it("go to onFollowUp while nothing reads their schedule's follow-ups", async () => {
    const onFollowUp = vi.fn<NonNullable<ConnectOptions["onFollowUp"]>>();
    const { deliver } = await scheduleWithFollowUp({ onFollowUp });

    await flush();
    await deliver(followUpOf());

    expect(onFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s1:1:then", to: "carol" }),
      expect.anything(),
    );
  });

  it("that couldn't be proposed are reported to onError", async () => {
    const onError = vi.fn<NonNullable<ConnectOptions["onError"]>>();
    const { schedule, deliver } = await scheduleWithFollowUp({ onError });

    await deliver(followUpOf({ taskId: undefined, error: "carol is offline" }));

    const [failure] = onError.mock.lastCall ?? [];
    expect(failure).toBeInstanceOf(FollowUpFailedError);
    expect(failure).toMatchObject({
      agent: "carol",
      scheduleId: "s1",
      runId: "s1:1",
      message:
        "Run s1:1 of schedule s1 wasn't followed up with carol: carol is offline",
    });

    await schedule.end();
    await expect(firstOf(schedule.followUps())).resolves.toBeUndefined();
  });

  it("are prepared by the schedule's executor, so their connections are set up with the schedule", async () => {
    const { relay, deliver, sent } = manualRelay();

    await launch({
      name: "scanner",
      network: relay,
      skills: [{ name: "scan", description: "Scans a repo" }],
      onTask: () => "No bugs",
    });

    void deliver({
      type: "task.propose",
      id: "s1",
      from: "alice",
      to: "scanner",
      text: "Scan the repo",
      skill: "scan",
      cron: daily,
      then,
    });

    await vi.waitFor(() =>
      expect(sent).toContainEqual(
        expect.objectContaining({
          type: "task.propose",
          to: "carol",
          skill: "triage",
          prepare: true,
          parent: { kind: "schedule", requester: "alice", id: "s1" },
        }),
      ),
    );
  });
});

const recurrenceOf = (number: number) =>
  ({
    type: "task.recur",
    id: `s1:${number}:notice`,
    from: "alice",
    to: "scanner",
    scheduleId: "s1",
    taskId: `s1:${number}`,
    run: number,
    text: "Scan the repo",
  }) as const;

const completionOf = (number: number) =>
  ({
    type: "task.complete",
    id: `s1:${number}:complete`,
    from: "scanner",
    to: "alice",
    taskId: `s1:${number}`,
  }) as const;

describe("schedule runs", () => {
  it("are collected once they end and the loop reading them moves on", async () => {
    const { schedule, deliver, sent } = await scheduleWithFollowUp();
    const runs = schedule.runs()[Symbol.asyncIterator]();
    const collected = () =>
      sent.flatMap((envelope) =>
        envelope.type === "collect" ? [envelope.taskId] : [],
      );

    await deliver(recurrenceOf(1));
    await deliver(recurrenceOf(2));
    const first = await runs.next();
    await deliver(completionOf(1));
    await first.value?.result();
    await flush();
    const held = collected();

    await runs.next();
    await deliver(completionOf(2));
    await flush();
    const moved = collected();

    await runs.return?.();
    await flush();

    expect(held).toEqual([]);
    expect(moved).toEqual(["s1:1"]);
    expect(collected()).toEqual(["s1:1", "s1:2"]);
  });
});
