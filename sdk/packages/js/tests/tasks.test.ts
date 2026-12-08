import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import type {
  Connection,
  ConnectOptions,
  EnvelopeDraft,
  IncomingMessage,
  IncomingTask,
  Proposal,
  Relay,
  Skill,
  TaskEvent,
  TaskStatus,
  TaskSummary,
  TaskUpdate,
  Verdict,
} from "../src/index.js";
import {
  accept,
  AgentJamError,
  connect,
  create,
  currentTask,
  defineSkill,
  InvalidInputError,
  MemoryRelay,
  reject,
  TaskCanceledError,
  TaskCommittedError,
  TaskFailedError,
  TaskRejectedError,
  TimeoutError,
  UncoveredCostError,
} from "../src/index.js";
import {
  aborted,
  card,
  collect,
  drain,
  flush,
  join,
  launch,
  type LaunchOptions,
  manualRelay,
  serve,
  sleep,
} from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const reportProgress = async () => currentTask()?.update("Halfway");

const anyKey = expect.any(String);

const forever = () => new Promise<void>(() => {});

const offer = {
  type: "task.propose" as const,
  id: "p",
  from: "alice",
  text: "Go",
};

describe("propose", () => {
  it("resolves with the task the executor runs once accepted", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "translator",
      network: relay,
      onTask: (task) => {
        executed = task;
        return `Bonjour (${task.text})`;
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("translator", "Hello");

    expect(await task.result()).toEqual([
      { id: expect.any(String), type: "text", text: "Bonjour (Hello)" },
    ]);

    expect(task.to).toBe("translator");
    expect(task.id).toBe(executed?.id);
    expect(executed).toMatchObject({
      from: "alice",
      text: "Hello",
      skill: undefined,
    });
  });

  it("is rejected by default when the recipient has no onTask handler", async () => {
    const relay = new MemoryRelay();
    await launch({ name: "mute", network: relay });
    const alice = await launch({ name: "alice", network: relay });

    const proposal = alice.propose("mute", "Do something");

    await expect(proposal).rejects.toBeInstanceOf(TaskRejectedError);
    await expect(proposal).rejects.toMatchObject({
      agent: "mute",
      reason: '"mute" does not accept tasks',
    });
  });

  it("accepts advertised skills and rejects others by default", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "translator",
      skills: [
        { name: "translate", description: "Translate text into French" },
      ],
      network: relay,
      onTask: (task) => task.skill ?? "none",
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("translator", "Hi", {
      skill: "translate",
    });

    expect(await task.result()).toMatchObject([{ text: "translate" }]);
    await expect(
      alice.propose("translator", "Hi", { skill: "math" }),
    ).rejects.toThrow('"translator" has no "math" skill');
  });

  it("rejects a skill the agent doesn't advertise before onProposal sees it", async () => {
    const relay = new MemoryRelay();
    const onProposal = vi.fn<() => Verdict>(() => accept());
    await launch({
      name: "translator",
      skills: [
        { name: "translate", description: "Translate text into French" },
      ],
      network: relay,
      onProposal,
      onTask: () => "Bonjour",
    });

    const alice = await launch({ name: "alice", network: relay });

    await expect(
      alice.propose("translator", "Hi", { skill: "math" }),
    ).rejects.toThrow('"translator" has no "math" skill');
    expect(onProposal).not.toHaveBeenCalled();
  });

  it("rejects every proposal without an onTask before onProposal sees it", async () => {
    const relay = new MemoryRelay();
    const onProposal = vi.fn<() => Verdict>(() => accept());
    await launch({ name: "mute", network: relay, onProposal });
    const alice = await launch({ name: "alice", network: relay });

    await expect(alice.propose("mute", "Do something")).rejects.toThrow(
      '"mute" does not accept tasks',
    );
    expect(onProposal).not.toHaveBeenCalled();
  });

  it("lets onProposal decide, passing it the proposal and the context with the agent", async () => {
    const relay = new MemoryRelay();
    const proposals: Proposal[] = [];
    await launch({
      name: "reporter",
      skills: [{ name: "pdf", description: "Builds PDF reports" }],
      network: relay,
      onProposal: (proposal, { agent }) => {
        proposals.push(proposal);
        return proposal.text.includes("PDF")
          ? accept()
          : reject(`${agent.name} only builds PDFs`);
      },
      onTask: () => "report",
    });

    const alice = await launch({ name: "alice", network: relay });

    await expect(
      alice.propose("reporter", "Draw a chart"),
    ).rejects.toMatchObject({
      reason: "reporter only builds PDFs",
    });

    await expect(
      alice.propose("reporter", "Build a PDF", { skill: "pdf" }),
    ).resolves.toBeDefined();

    expect(proposals).toEqual([
      {
        from: "alice",
        principal: "guest:alice",
        text: "Draw a chart",
        attachments: [],
      },
      {
        from: "alice",
        principal: "guest:alice",
        text: "Build a PDF",
        skill: "pdf",
        attachments: [],
      },
    ]);
  });

  it("rejects with the executor's error when onProposal throws", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "broken",
      network: relay,
      onProposal: () => {
        throw new Error("policy service is down");
      },
      onTask: () => "Hi",
    });

    const alice = await launch({ name: "alice", network: relay });

    await expect(alice.propose("broken", "Hi")).rejects.toThrow(
      "policy service is down",
    );
  });

  it("cancels a task that is accepted after the proposal timed out", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "slow",
      network: relay,
      onProposal: async () => {
        await sleep(30);
        return accept();
      },
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    const alice = await launch({
      name: "alice",
      network: relay,
      timeoutMs: 10,
    });

    await expect(alice.propose("slow", "Hi")).rejects.toBeInstanceOf(
      TimeoutError,
    );

    await vi.waitFor(() => expect(executed?.signal.aborted).toBe(true));
  });

  it("applies the timeout to the verdict rather than the task's runtime", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async () => {
        await sleep(30);
        return "done";
      },
    });

    const alice = await launch({
      name: "alice",
      network: relay,
      timeoutMs: 10,
    });

    const task = await alice.propose("worker", "Take your time");

    expect(await task.result()).toMatchObject([{ text: "done" }]);
  });
});

describe("task events", () => {
  it("streams updates published by the task or through currentTask()", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        await task.update("Starting");
        await reportProgress();
        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");

    expect(await collect(task.events())).toEqual([
      { type: "update", text: "Starting", key: anyKey, status: "completed" },
      { type: "update", text: "Halfway", key: anyKey, status: "completed" },
      {
        type: "artifact",
        artifact: { id: expect.any(String), type: "text", text: "Done" },
      },
    ]);
  });

  it("revises an update in place through its handle, keeping its key and group", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        const edit = await task.update("Editing main.ts", {
          status: "working",
          group: "files",
        });

        await task.update("Running tests", { status: "working", key: "tests" });
        await edit.update("Editing main.ts (2/3)");
        await edit.complete("Edited main.ts");
        await task.update("Tests failed", { status: "failed", key: "tests" });
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");
    const events = await collect(task.events());
    const [first] = events;
    const key = first?.type === "update" && first.key;

    expect(events).toEqual([
      {
        type: "update",
        text: "Editing main.ts",
        key,
        status: "working",
        group: "files",
      },
      {
        type: "update",
        text: "Running tests",
        key: "tests",
        status: "working",
      },
      {
        type: "update",
        text: "Editing main.ts (2/3)",
        key,
        status: "working",
        group: "files",
      },
      {
        type: "update",
        text: "Edited main.ts",
        key,
        status: "completed",
        group: "files",
      },
      { type: "update", text: "Tests failed", key: "tests", status: "failed" },
    ]);
  });

  it("sends nothing from an update's handle once its task ended", async () => {
    const relay = new MemoryRelay();
    let editing: TaskUpdate | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        editing = await task.update("Editing", { status: "working" });
      },
    });

    const client = await join(relay, card("client"));
    await client.connection.send({
      type: "task.propose",
      id: "p1",
      to: "worker",
      text: "Go",
    });

    await vi.waitFor(() =>
      expect(client.inbox.at(-1)?.type).toBe("task.complete"),
    );

    await editing?.complete("Edited");
    await flush();

    expect(client.inbox.map((envelope) => envelope.type)).toEqual([
      "task.accept",
      "task.update",
      "task.complete",
    ]);
  });

  it("shows a step as working while it runs, then settles it to its done text", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        const lines = await task.step("Reading the logs", async () => 42, {
          done: "Read the logs",
          key: "logs",
          group: "evidence",
        });

        return `${lines} lines`;
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");
    const events = await collect(task.events());

    expect(events.filter((event) => event.type === "update")).toEqual([
      {
        type: "update",
        text: "Reading the logs",
        key: "logs",
        status: "working",
        group: "evidence",
      },
      {
        type: "update",
        text: "Read the logs",
        key: "logs",
        status: "completed",
        group: "evidence",
      },
    ]);

    await expect(task.result()).resolves.toMatchObject([
      { type: "text", text: "42 lines" },
    ]);
  });

  it("keeps a step's text when it has no done text", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        await task.step("Checking fares", async () => undefined, {
          key: "fares",
        });
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");

    expect(await collect(task.events())).toEqual([
      {
        type: "update",
        text: "Checking fares",
        key: "fares",
        status: "working",
      },
      {
        type: "update",
        text: "Checking fares",
        key: "fares",
        status: "completed",
      },
    ]);
  });

  it("fails a step whose work throws, and rethrows its error", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        await task.step(
          "Booking the flight",
          async () => {
            throw new Error("Sold out");
          },
          { done: "Booked the flight", key: "booking" },
        );
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");
    const events: TaskEvent[] = [];

    await expect(drain(task.events(), events)).rejects.toThrow("Sold out");

    expect(events.at(-1)).toEqual({
      type: "update",
      text: "Booking the flight",
      key: "booking",
      status: "failed",
    });
  });

  it("leaves a step its work settled itself as it is", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        await task.step(
          "Searching airlines",
          async (search) => search.complete("Found 3 offers"),
          { done: "Searched airlines", key: "search" },
        );
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");

    expect(await collect(task.events())).toEqual([
      {
        type: "update",
        text: "Searching airlines",
        key: "search",
        status: "working",
      },
      {
        type: "update",
        text: "Found 3 offers",
        key: "search",
        status: "completed",
      },
    ]);
  });

  it("sends nothing from a step whose task already ended", async () => {
    const relay = new MemoryRelay();
    let finish: (() => void) | undefined;
    const stepped = new Promise<void>((resolve) => (finish = resolve));
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        void (async () => {
          await stepped;
          await task.step("Late", async () => undefined, { done: "Too late" });
        })();
      },
    });

    const client = await join(relay, card("client"));
    await client.connection.send({
      type: "task.propose",
      id: "p1",
      to: "worker",
      text: "Go",
    });

    await vi.waitFor(() =>
      expect(client.inbox.at(-1)?.type).toBe("task.complete"),
    );

    finish?.();
    await flush();

    expect(client.inbox.map((envelope) => envelope.type)).toEqual([
      "task.accept",
      "task.complete",
    ]);
  });

  it("replays every event to consumers that start late", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        await task.update("Working");
        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");
    await task.result();

    expect(await collect(task.events())).toHaveLength(2);
    expect(await collect(task.events())).toHaveLength(2);
  });

  it("returns undefined from currentTask() outside of a task", () => {
    expect(currentTask()).toBeUndefined();
  });

  it("fails the task after its earlier events when onTask throws", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        await task.update("Trying");
        throw new Error("model overloaded");
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const events: TaskEvent[] = [];

    const task = await alice.propose("worker", "Go");

    await expect(task.result()).rejects.toBeInstanceOf(TaskFailedError);
    await expect(drain(task.events(), events)).rejects.toThrow(
      "model overloaded",
    );

    expect(events).toEqual([
      { type: "update", text: "Trying", key: anyKey, status: "completed" },
    ]);
  });
});

describe("cancel", () => {
  it("aborts the executor's signal and rejects the requester's result and events", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Loop forever");
    await task.cancel("No longer needed");

    await expect(task.result()).rejects.toBeInstanceOf(TaskCanceledError);
    await expect(collect(task.events())).rejects.toThrow("No longer needed");
    await vi.waitFor(() => expect(executed?.signal.aborted).toBe(true));
    expect(executed?.signal.reason).toBeInstanceOf(TaskCanceledError);
  });

  it("cancels an accepted task when the proposal's signal aborts", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const controller = new AbortController();

    const task = await alice.propose("worker", "Loop forever", {
      signal: controller.signal,
    });

    controller.abort(new Error("user left"));

    await expect(task.result()).rejects.toThrow("user left");
    await vi.waitFor(() => expect(executed?.signal.aborted).toBe(true));
  });
});

describe("idempotency", () => {
  it("answers a retried proposal with the task it already started", async () => {
    const relay = new MemoryRelay();
    const onTask = vi.fn<(task: IncomingTask) => Promise<void>>((task) =>
      aborted(task.signal),
    );

    await launch({ name: "worker", network: relay, onTask });
    const alice = await launch({ name: "alice", network: relay });

    const first = await alice.propose("worker", "Go", { idempotencyKey: "k" });
    const retry = await alice.propose("worker", "Go", { idempotencyKey: "k" });

    expect(retry).toBe(first);
    expect(onTask).toHaveBeenCalledTimes(1);
    await first.cancel();
  });

  it("starts a fresh task when a key is retried after its task ended", async () => {
    const relay = new MemoryRelay();
    const onTask = vi.fn<() => string>(() => "done");
    await launch({ name: "worker", network: relay, onTask });
    const alice = await launch({ name: "alice", network: relay });

    const first = await alice.propose("worker", "Go", { idempotencyKey: "k" });
    await first.result();
    await flush();
    const retry = await alice.propose("worker", "Go", { idempotencyKey: "k" });
    await retry.result();

    expect(retry).not.toBe(first);
    expect([first.id, retry.id]).toEqual(["k", "k"]);
    expect(onTask).toHaveBeenCalledTimes(2);
  });

  it("remembers the verdict on a rejected proposal", async () => {
    const relay = new MemoryRelay();
    const onProposal = vi.fn<() => Verdict>(() => reject("busy"));
    await launch({
      name: "worker",
      network: relay,
      onProposal,
      onTask: () => "done",
    });

    const alice = await launch({ name: "alice", network: relay });
    const propose = () =>
      alice.propose("worker", "Go", { idempotencyKey: "k" });

    await expect(propose()).rejects.toThrow("busy");
    await expect(propose()).rejects.toThrow("busy");
    expect(onProposal).toHaveBeenCalledTimes(1);
  });

  it("acknowledges an accepted proposal only once its task has ended", async () => {
    const { relay, deliver, sent } = manualRelay();
    const finish = Promise.withResolvers<string>();
    await launch({
      name: "worker",
      network: relay,
      onTask: () => finish.promise,
    });
    let acknowledged = false;

    const delivery = deliver({ ...offer, to: "worker" }).then(() => {
      acknowledged = true;
    });

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await flush();
    expect(acknowledged).toBe(false);

    finish.resolve("done");
    await delivery;
    expect(sent.map((envelope) => envelope.type)).toEqual([
      "task.accept",
      "task.artifact",
      "task.complete",
    ]);
  });

  it("acknowledges a rejected proposal once the verdict is sent", async () => {
    const { relay, deliver, sent } = manualRelay();
    await launch({ name: "mute", network: relay });

    await deliver({ ...offer, to: "mute" });

    expect(sent).toMatchObject([{ type: "task.reject", replyTo: "p" }]);
  });

  it("resumes a redelivered proposal under the same task id after a restart", async () => {
    const before = manualRelay();
    const after = manualRelay();
    await launch({ name: "worker", network: before.relay, onTask: forever });
    await launch({ name: "worker", network: after.relay, onTask: forever });

    void before.deliver({ ...offer, to: "worker" });
    void after.deliver({ ...offer, to: "worker" });
    await vi.waitFor(() => expect(after.sent).toHaveLength(1));

    for (const { sent } of [before, after]) {
      expect(sent).toEqual([
        {
          type: "task.accept",
          id: expect.any(String),
          to: "alice",
          replyTo: "p",
        },
      ]);
    }
  });
});

describe("task wire protocol", () => {
  it("identifies an accepted task by the proposal its acceptance answers", async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });
    const routing = { from: "bob", to: "alice" };

    const proposal = alice.propose("bob", "Go", { idempotencyKey: "p" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await deliver({ ...routing, type: "task.accept", id: "a", replyTo: "p" });
    const task = await proposal;

    await deliver({
      ...routing,
      type: "task.update",
      id: "u",
      taskId: "p",
      text: "Working",
    });

    await deliver({ ...routing, type: "task.complete", id: "c", taskId: "p" });

    expect(task.id).toBe("p");
    expect(await collect(task.events())).toEqual([
      { type: "update", text: "Working", key: "u", status: "completed" },
    ]);
  });

  it("ignores repeated task envelopes", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({ name: "alice", network: relay });
    const bob = await join(relay, card("bob"));

    const proposal = alice.propose("bob", "Go");
    await flush();
    const proposalId = bob.inbox[0]!.id;
    const routing = { to: "alice", taskId: proposalId };
    const accepted = {
      to: "alice",
      type: "task.accept" as const,
      id: "a",
      replyTo: proposalId,
    };

    const update = { ...routing, type: "task.update" as const, id: "u" };
    await bob.connection.send(accepted);
    await bob.connection.send(accepted);
    await bob.connection.send({ ...update, text: "Working" });
    await bob.connection.send({ ...update, text: "Working" });
    await bob.connection.send({ ...routing, type: "task.complete", id: "c" });
    const task = await proposal;

    expect(await collect(task.events())).toEqual([
      { type: "update", text: "Working", key: "u", status: "completed" },
    ]);

    expect(bob.inbox.map((envelope) => envelope.type)).toEqual([
      "task.propose",
    ]);
  });

  it("starts over when the executor accepts the task again", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({ name: "alice", network: relay });
    const bob = await join(relay, card("bob"));

    const proposal = alice.propose("bob", "Go", { idempotencyKey: "p" });
    await flush();
    const routing = { to: "alice", taskId: "p" };
    const accepted = {
      to: "alice",
      type: "task.accept" as const,
      replyTo: "p",
    };

    const chunk = {
      ...routing,
      type: "task.artifact" as const,
      artifactId: "a",
      kind: "text" as const,
      last: false,
    };

    await bob.connection.send({ ...accepted, id: "first" });
    await bob.connection.send({ ...chunk, id: "c1", chunk: "Half" });
    await bob.connection.send({ ...accepted, id: "second" });
    await bob.connection.send({
      ...chunk,
      id: "c2",
      chunk: "Whole",
      last: true,
    });

    await bob.connection.send({
      ...routing,
      type: "task.complete",
      id: "done",
    });

    const task = await proposal;

    expect((await collect(task.events())).map((event) => event.type)).toEqual([
      "delta",
      "restart",
      "artifact",
    ]);

    expect(await task.result()).toMatchObject([
      { type: "text", text: "Whole" },
    ]);
  });

  it("discards keyed artifacts and numbers revisions afresh when the executor starts over", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({ name: "alice", network: relay });
    const bob = await join(relay, card("bob"));

    const proposal = alice.propose("bob", "Go", { idempotencyKey: "p" });
    await flush();
    const routing = { to: "alice", taskId: "p" };
    const accepted = {
      to: "alice",
      type: "task.accept" as const,
      replyTo: "p",
    };

    const keyed = {
      ...routing,
      type: "task.artifact" as const,
      kind: "text" as const,
      key: "report",
      last: true,
    };

    await bob.connection.send({ ...accepted, id: "first" });
    await bob.connection.send({
      ...keyed,
      id: "c1",
      artifactId: "a",
      chunk: "Old",
    });

    await bob.connection.send({ ...accepted, id: "second" });
    await bob.connection.send({
      ...keyed,
      id: "c2",
      artifactId: "b",
      chunk: "New",
    });

    await bob.connection.send({
      ...routing,
      type: "task.complete",
      id: "done",
    });

    const task = await proposal;

    expect((await collect(task.events())).map((event) => event.type)).toEqual([
      "artifact",
      "restart",
      "artifact",
    ]);

    expect(await task.result()).toMatchObject([
      { text: "New", key: "report", revision: 1 },
    ]);
  });

  it("fails an accepted task that the restarted executor rejects", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({ name: "alice", network: relay });
    const bob = await join(relay, card("bob"));
    const reply = { to: "alice", replyTo: "p" };

    const proposal = alice.propose("bob", "Go", { idempotencyKey: "p" });
    await flush();
    await bob.connection.send({ ...reply, type: "task.accept", id: "a" });
    const task = await proposal;
    await bob.connection.send({
      ...reply,
      type: "task.reject",
      id: "r",
      reason: "busy",
    });

    await expect(task.result()).rejects.toThrow(
      new TaskRejectedError("bob", "busy"),
    );
  });

  it("cancels progress on tasks it isn't tracking", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({ name: "alice", network: relay });
    const bob = await join(relay, card("bob"));
    const routing = { to: "alice", taskId: "ghost" };

    const proposal = alice.propose("bob", "Go", { idempotencyKey: "ghost" });
    await flush();
    await bob.connection.send({
      type: "task.reject",
      id: "r",
      to: "alice",
      replyTo: "ghost",
      reason: "busy",
    });

    await expect(proposal).rejects.toBeInstanceOf(TaskRejectedError);
    await bob.connection.send({
      ...routing,
      type: "task.update",
      id: "u",
      text: "Still working",
    });

    await bob.connection.send({ ...routing, type: "task.complete", id: "c" });
    await vi.waitFor(() => expect(bob.inbox).toHaveLength(2));

    expect(bob.inbox[1]).toMatchObject({
      type: "task.cancel",
      taskId: "ghost",
      reason: "alice is no longer tracking this task",
    });
  });

  it("sends exactly one terminal envelope and nothing after it", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return "done";
      },
    });

    const client = await join(relay, card("client"));

    await client.connection.send({
      type: "task.propose",
      id: "p1",
      to: "worker",
      text: "Go",
    });

    await vi.waitFor(() =>
      expect(client.inbox.at(-1)?.type).toBe("task.complete"),
    );

    await executed?.update("late");
    await executed?.deliver("late artifact");
    await flush();

    expect(client.inbox.map((envelope) => envelope.type)).toEqual([
      "task.accept",
      "task.artifact",
      "task.complete",
    ]);
  });

  it("ignores task envelopes from anyone but the executor", async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });

    const proposal = alice.propose("worker", "Go", { idempotencyKey: "p" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await deliver({
      type: "task.accept",
      id: "a",
      from: "worker",
      to: "alice",
      replyTo: "p",
    });

    const task = await proposal;
    const forged = { id: "forged", from: "mallory", to: "alice", taskId: "p" };
    await deliver({ ...forged, type: "task.update", text: "forged" });
    await deliver({ ...forged, type: "task.complete" });

    const events: TaskEvent[] = [];
    await task.cancel();

    await expect(drain(task.events(), events)).rejects.toBeInstanceOf(
      TaskCanceledError,
    );

    expect(events).toEqual([]);
  });

  it("ignores cancels from anyone but the requester", async () => {
    const { relay, deliver } = manualRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    void deliver({ ...offer, to: "worker" });
    await vi.waitFor(() => expect(executed).toBeDefined());
    await deliver({
      type: "task.cancel",
      id: "x",
      from: "mallory",
      to: "worker",
      taskId: "p",
    });

    await flush();

    expect(executed?.signal.aborted).toBe(false);
  });

  it("aborts the task with the code the relay canceled it for", async () => {
    const { relay, deliver } = manualRelay();
    let executed: IncomingTask | undefined;

    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    void deliver({ ...offer, to: "worker" });
    await vi.waitFor(() => expect(executed).toBeDefined());

    await deliver({
      type: "task.cancel",
      id: "x",
      from: "alice",
      to: "worker",
      taskId: "p",
      reason: "The task's charge reached the requester's maxPriceCents",
      code: "max_price_reached",
    });

    expect(executed?.signal.reason).toEqual(
      new TaskCanceledError(
        "The task's charge reached the requester's maxPriceCents",
        "max_price_reached",
      ),
    );

    expect(executed?.signal.reason).toHaveProperty("code", "max_price_reached");
  });
});

describe("close", () => {
  it("fails running tasks when the executor disconnects", async () => {
    const relay = new MemoryRelay();
    const worker = await launch({
      name: "worker",
      network: relay,
      onTask: (task) => aborted(task.signal),
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");
    await worker.close();

    await expect(task.result()).rejects.toThrow("worker disconnected");
  });

  it("fails outgoing tasks when the executor's connection drops", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({ name: "alice", network: relay });
    const bob = await join(relay, card("bob"));

    const proposal = alice.propose("bob", "Go");
    await flush();
    await bob.connection.send({
      type: "task.accept",
      id: "a",
      to: "alice",
      replyTo: bob.inbox[0]!.id,
    });

    const task = await proposal;
    await bob.connection.close();

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError("bob disconnected"),
    );
  });

  it("runs a task whose requester left before it was accepted", async () => {
    const relay = new MemoryRelay();
    const onError = vi.fn<(error: unknown) => void>();
    const onTask = vi.fn<() => string>(() => "done");
    await launch({
      name: "worker",
      network: relay,
      onError,
      onProposal: async () => {
        await sleep(10);
        return accept();
      },
      onTask,
    });

    const client = await join(relay, card("client"));

    await client.connection.send({
      type: "task.propose",
      id: "p1",
      to: "worker",
      text: "Go",
    });

    await client.connection.close();

    await vi.waitFor(() => expect(onTask).toHaveBeenCalled());
    await flush();

    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps incoming tasks running when the requester's connection drops", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    const client = await join(relay, card("client"));

    await client.connection.send({
      type: "task.propose",
      id: "p1",
      to: "worker",
      text: "Go",
    });

    await vi.waitFor(() => expect(executed).toBeDefined());
    await client.connection.close();
    await flush();

    expect(executed?.signal.aborted).toBe(false);
  });

  it("keeps outgoing tasks running when the requester disconnects", async () => {
    const relay = new MemoryRelay();
    const onError = vi.fn<(error: unknown) => void>();
    const finish = Promise.withResolvers<string>();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onError,
      onTask: (task) => {
        executed = task;
        return finish.promise;
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");
    await vi.waitFor(() => expect(executed).toBeDefined());
    await alice.close();

    await expect(task.result()).rejects.toThrow(
      "alice disconnected. The task keeps running",
    );

    finish.resolve("done");
    await flush();

    expect(executed?.signal.aborted).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });
});

const constructSummary = (id: string, status: TaskStatus): TaskSummary => ({
  id,
  agent: "bob",
  status,
  text: "Report",
  hasResult: false,
  unread: status !== "working",
  createdAt: new Date(),
});

const constructReattach = (taskId: string) => ({
  type: "task.reattach",
  id: expect.any(String),
  to: "bob",
  taskId,
});

describe("collect", () => {
  it("reattaches the tasks earlier sessions delegated and replays what they sent", async () => {
    const tasks = vi.fn<NonNullable<Connection["tasks"]>>(async (query) =>
      query.unread
        ? {
            tasks: [
              constructSummary("done", "completed"),
              constructSummary("dropped", "canceled"),
            ],
          }
        : { tasks: [constructSummary("open", "working")] },
    );

    const { relay, deliver, sent } = manualRelay(undefined, tasks);
    const alice = await launch({ name: "alice", network: relay });

    const [open, done, dropped] = await alice.collect();

    expect(tasks).toHaveBeenCalledWith({
      statuses: ["proposed", "requires_action", "working"],
      limit: 100,
    });

    expect(tasks).toHaveBeenCalledWith({ unread: true, limit: 100 });
    expect(sent).toEqual([
      constructReattach("open"),
      constructReattach("done"),
      constructReattach("dropped"),
    ]);

    const routing = { from: "bob", to: "alice" };
    await deliver({
      ...routing,
      type: "task.accept",
      id: "a",
      replyTo: "open",
    });
    await deliver({
      ...routing,
      type: "task.update",
      id: "u",
      taskId: "open",
      text: "halfway",
    });
    await deliver({
      ...routing,
      type: "task.complete",
      id: "c",
      taskId: "done",
    });
    await deliver({
      ...routing,
      type: "task.fail",
      id: "f",
      taskId: "dropped",
      error: "The task ended as canceled",
    });

    const events = open!.events()[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: "update", text: "halfway", key: "u", status: "completed" },
    });

    await expect(done!.result()).resolves.toEqual([]);
    await expect(dropped!.result()).rejects.toThrow("ended as canceled");
  });

  it("pages through every task and leaves the ones it follows alone", async () => {
    const { relay, deliver, sent } = manualRelay(undefined, async (query) => {
      if (query.unread) return { tasks: [] };

      return query.cursor
        ? { tasks: [constructSummary("older", "working")] }
        : { tasks: [constructSummary(sent[0]!.id, "working")], next: "page-2" };
    });

    const alice = await launch({ name: "alice", network: relay });
    const proposal = alice.propose("bob", "Report");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await deliver({
      type: "task.accept",
      id: "a",
      from: "bob",
      to: "alice",
      replyTo: sent[0]!.id,
    });

    const followed = await proposal;

    const collected = await alice.collect();

    expect(collected.map(({ id }) => id)).toEqual(["older"]);
    expect(collected).not.toContain(followed);
    expect(sent.slice(1)).toEqual([constructReattach("older")]);
  });

  it("refuses on a relay that doesn't list tasks", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });

    await expect(alice.collect()).rejects.toThrow(
      "This relay doesn't list tasks",
    );
  });
});

const work = async (
  onTask: NonNullable<ConnectOptions["onTask"]>,
  skill?: Skill,
) => {
  const { relay, deliver, sent } = manualRelay();
  await launch({
    name: "worker",
    network: relay,
    onTask,
    ...(skill && { skills: [skill] }),
  });

  await deliver({
    ...offer,
    to: "worker",
    ...(skill && { skill: skill.name }),
  });
  return sent.at(-1);
};

const costPlus: Skill = {
  name: "research",
  description: "Researches a topic",
  price: {
    model: "cost_plus",
    markupBps: 2_000,
    minAuthorizedCents: 1_000,
    currency: "usd",
  },
};

async function* generateTokens(task: IncomingTask) {
  for (const token of ["a", "b", "c"]) {
    task.incrementCost(2);
    yield token;
  }
}

const recordStep = (
  task: Pick<IncomingTask, "incrementCost">,
  costCents: number,
) => task.incrementCost(costCents);

describe("incrementCost", () => {
  it("reports the sum of the executor's increments with task.complete", async () => {
    const outcome = await work((task) => {
      task.incrementCost(200);
      task.incrementCost(300);
      return "done";
    });

    expect(outcome).toMatchObject({ type: "task.complete", costCents: 500 });
  });

  it("sums increments in fractions of a cent", async () => {
    const outcome = await work((task) => {
      task.incrementCost(0.0137);
      task.incrementCost(0.0042);
      return "done";
    });

    expect(outcome).toMatchObject({ type: "task.complete" });
    expect(outcome?.type === "task.complete" && outcome.costCents).toBeCloseTo(
      0.0179,
    );
  });

  it("sums increments made while artifacts stream", async () => {
    const outcome = await work((task) => {
      task.incrementCost(1);
      return generateTokens(task);
    });

    expect(outcome).toMatchObject({ type: "task.complete", costCents: 7 });
  });

  it("leaves the cost off tasks that never increment it", async () => {
    const outcome = await work(() => "done");

    expect(outcome?.type).toBe("task.complete");
    expect(outcome).not.toHaveProperty("costCents");
  });

  it("completes a cost-plus task that increments its cost", async () => {
    const outcome = await work((task) => {
      task.incrementCost(0);
      return "done";
    }, costPlus);

    expect(outcome).toMatchObject({ type: "task.complete", costCents: 0 });
  });

  it("completes a cost-plus task that never increments its cost at no cost", async () => {
    const outcome = await work(() => "done", costPlus);

    expect(outcome?.type).toBe("task.complete");
    expect(outcome).not.toHaveProperty("costCents");
  });

  it("completes a cost-plus task at no cost through a MemoryRelay", async () => {
    const alice = await serve({
      name: "worker",
      skills: [{ ...costPlus, perform: () => "done" }],
    });

    const task = await alice.propose("worker", "Research", {
      skill: "research",
    });

    await expect(task.result()).resolves.toMatchObject([{ text: "done" }]);
  });

  it("reports what a helper adds through the task from perform's finally block", async () => {
    const outcome = await work(() => undefined, {
      ...costPlus,
      perform: (task) => {
        try {
          recordStep(task, 0.0137);
          return "done";
        } finally {
          recordStep(task, 0.0042);
        }
      },
    });

    expect(outcome).toMatchObject({ type: "task.complete" });
    expect(outcome?.type === "task.complete" && outcome.costCents).toBeCloseTo(
      0.0179,
    );
  });

  it.each([-1, -0.5, Number.NaN, Infinity])(
    "refuses an increment of %d",
    async (cost) => {
      let refusal: unknown;

      const outcome = await work((task) => {
        task.incrementCost(100);

        try {
          task.incrementCost(cost);
        } catch (error) {
          refusal = error;
        }

        return "done";
      });

      expect(refusal).toBeInstanceOf(AgentJamError);
      expect(outcome).toMatchObject({ type: "task.complete", costCents: 100 });
    },
  );
});

const listCostReports = (sent: EnvelopeDraft[]) =>
  sent.flatMap((envelope) =>
    envelope.type === "task.cost" ? [envelope.costCents] : [],
  );

const startCostPlus = async (
  skill: Skill,
  { heldCents, from = "alice" }: { heldCents?: number; from?: string } = {},
) => {
  const { relay, deliver, sent } = manualRelay();
  const done = Promise.withResolvers<void>();
  const started = Promise.withResolvers<IncomingTask>();

  await launch({
    name: "worker",
    network: relay,
    skills: [skill],
    onTask: async (task) => {
      started.resolve(task);
      await done.promise;
      return "done";
    },
  });

  const outcome = deliver({
    ...offer,
    from,
    to: "worker",
    skill: skill.name,
    ...(heldCents !== undefined && { heldCents }),
  });

  return {
    task: await started.promise,
    sent,
    deliver,
    finish: async () => {
      done.resolve();
      await outcome;
    },
  };
};

describe("cost reports", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports a cost-plus task's running cost to the relay at most once a second", async () => {
    vi.useFakeTimers();
    const { task, sent, finish } = await startCostPlus(costPlus);

    task.incrementCost(1);
    task.incrementCost(2);
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toContainEqual({
      type: "task.cost",
      id: expect.any(String),
      to: "alice",
      taskId: "p",
      costCents: 3,
    });

    task.incrementCost(4);
    await vi.advanceTimersByTimeAsync(999);

    expect(listCostReports(sent)).toEqual([3]);

    await vi.advanceTimersByTimeAsync(1);

    expect(listCostReports(sent)).toEqual([3, 7]);

    await finish();
  });

  it("reports right away once the charge reaches half or all of the hold", async () => {
    vi.useFakeTimers();
    const { task, sent, finish } = await startCostPlus(costPlus, {
      heldCents: 12,
    });

    task.incrementCost(1);
    await vi.advanceTimersByTimeAsync(0);
    task.incrementCost(4);
    await vi.advanceTimersByTimeAsync(0);
    task.incrementCost(1);
    await vi.advanceTimersByTimeAsync(0);
    task.incrementCost(4);
    await vi.advanceTimersByTimeAsync(0);

    expect(listCostReports(sent)).toEqual([1, 5, 10]);

    await finish();
  });

  it("sends the cost it hasn't reported yet before completing, then stops reporting", async () => {
    vi.useFakeTimers();
    const { task, sent, finish } = await startCostPlus(costPlus);

    task.incrementCost(1);
    await vi.advanceTimersByTimeAsync(0);
    task.incrementCost(2);
    await finish();
    await vi.advanceTimersByTimeAsync(2000);

    expect(sent.slice(-2)).toMatchObject([
      { type: "task.cost", costCents: 3 },
      { type: "task.complete", costCents: 3 },
    ]);

    expect(listCostReports(sent)).toEqual([1, 3]);
  });

  it("reports the running cost of a task the agent proposed to itself, which the task it's part of pays", async () => {
    vi.useFakeTimers();
    const { task, sent, finish } = await startCostPlus(costPlus, {
      from: "worker",
    });

    task.incrementCost(3);
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "task.cost",
        to: "worker",
        costCents: 3,
      }),
    );

    await finish();
  });

  it("reports no running cost for a skill that isn't priced cost-plus", async () => {
    const { task, sent, finish } = await startCostPlus({
      name: "research",
      description: "Researches a topic",
    });

    task.incrementCost(5);
    await sleep(10);
    await finish();

    expect(listCostReports(sent)).toEqual([]);
    expect(sent.at(-1)).toMatchObject({ type: "task.complete", costCents: 5 });
  });

  it("exposes the relay's hold and updates it from task.budget", async () => {
    const { task, deliver, finish } = await startCostPlus(costPlus, {
      heldCents: 50,
    });

    expect(task.heldCents).toBe(50);

    await deliver({
      type: "task.budget",
      id: "b",
      from: "alice",
      to: "worker",
      taskId: "p",
      heldCents: 120,
    });

    expect(task.heldCents).toBe(120);

    await finish();
  });

  it("leaves the hold undefined on relays that don't hold funds", async () => {
    const network = new MemoryRelay();
    let held: number | null | undefined = null;

    await launch({
      name: "worker",
      network,
      skills: [costPlus],
      onTask: (task) => {
        held = task.heldCents;
        task.incrementCost(1);
        return "done";
      },
    });

    const alice = await launch({ name: "alice", network });
    const task = await alice.propose("worker", "Go", { skill: "research" });

    await expect(task.result()).resolves.toHaveLength(1);
    expect(held).toBeUndefined();
  });
});

const booking: Skill = {
  name: "book",
  description: "Books a flight",
  irreversible: true,
};

const bookOnce = async (
  onTask: NonNullable<ConnectOptions["onTask"]>,
  skill = booking,
  relay: Relay = new MemoryRelay(),
) => {
  await launch({ name: "agency", network: relay, skills: [skill], onTask });
  const alice = await launch({ name: "alice", network: relay });

  return alice.propose("agency", "Book my flight", { skill: skill.name });
};

describe("commit", () => {
  it("passes the relay's refusal of a cancel once the executor commits on, and lets the task finish", async () => {
    const relay = new ScriptedRelay();
    const purchase = Promise.withResolvers<string>();
    let executed: IncomingTask | undefined;

    const task = await bookOnce(
      async (incoming) => {
        executed = incoming;
        await incoming.commit();

        return purchase.promise;
      },
      booking,
      relay,
    );

    const events: TaskEvent[] = [];
    const draining = drain(task.events(), events);
    await vi.waitFor(() => expect(events).toEqual([{ type: "commit" }]));
    relay.refuseNext(
      "task.cancel",
      new TaskCommittedError(`agency committed to task "${task.id}"`),
    );

    await expect(task.cancel()).rejects.toBeInstanceOf(TaskCommittedError);

    purchase.resolve("Booked");
    await draining;

    expect(executed?.signal.aborted).toBe(false);

    expect(await task.result()).toEqual([
      { id: expect.any(String), type: "text", text: "Booked" },
    ]);
  });

  it("cancels a task of an irreversible skill its executor hasn't committed yet", async () => {
    const task = await bookOnce((incoming) => aborted(incoming.signal));

    await task.cancel();

    await expect(task.result()).rejects.toBeInstanceOf(TaskCanceledError);
  });

  it("keeps a committed task running when its requester disconnects", async () => {
    const relay = new MemoryRelay();
    const committed = Promise.withResolvers<IncomingTask>();

    await launch({
      name: "agency",
      network: relay,
      skills: [booking],
      onTask: async (incoming) => {
        await incoming.commit();
        committed.resolve(incoming);

        return forever();
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    await alice.propose("agency", "Book my flight", { skill: "book" });
    const executed = await committed.promise;
    await flush();

    await alice.close();
    await flush();

    expect(executed.signal.aborted).toBe(false);
  });

  it("refuses to commit a task that has ended", async () => {
    let executed: IncomingTask | undefined;

    const task = await bookOnce((incoming) => {
      executed = incoming;
      return "Booked";
    });

    await task.result();

    await expect(executed!.commit()).rejects.toThrow(
      `Task "${task.id}" has ended, so it can't be committed`,
    );
  });

  describe("of a flat-priced task", () => {
    const summary: Skill = {
      name: "summarize",
      description: "Summarizes a report",
      price: { model: "flat", amountCents: 500, currency: "usd" },
    };

    it("passes the relay's refusal of a cancel once the executor sent part of its result on", async () => {
      const relay = new ScriptedRelay();
      const finish = Promise.withResolvers<string>();

      const task = await bookOnce(
        async (incoming) => {
          await incoming.deliver("First half");

          return finish.promise;
        },
        summary,
        relay,
      );

      const events: TaskEvent[] = [];
      const draining = drain(task.events(), events);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      relay.refuseNext(
        "task.cancel",
        new TaskCommittedError(
          `agency committed to task "${task.id}" or sent part of its result, so it can't be canceled`,
        ),
      );

      await expect(task.cancel()).rejects.toEqual(
        new TaskCommittedError(
          `agency committed to task "${task.id}" or sent part of its result, so it can't be canceled`,
        ),
      );

      finish.resolve("Second half");
      await draining;

      await expect(task.result()).resolves.toHaveLength(2);
    });

    it("cancels a flat-priced task before it sent any of its result", async () => {
      const task = await bookOnce(
        (incoming) => aborted(incoming.signal),
        summary,
      );

      await task.cancel();

      await expect(task.result()).rejects.toBeInstanceOf(TaskCanceledError);
    });
  });

  describe("of a cost-plus task", () => {
    const purchase = { ...costPlus, irreversible: true };

    it("lets the requester cancel once the executor sent part of its result", async () => {
      const task = await bookOnce(async (incoming) => {
        incoming.incrementCost(1);
        await incoming.deliver("First half");

        return aborted(incoming.signal);
      }, costPlus);

      const events: TaskEvent[] = [];
      const draining = drain(task.events(), events);
      await vi.waitFor(() => expect(events).toHaveLength(1));

      await task.cancel();

      await expect(draining).rejects.toBeInstanceOf(TaskCanceledError);
      await expect(task.result()).rejects.toBeInstanceOf(TaskCanceledError);
    });

    it("reports the task's whole cost with the commit, which its completion repeats", async () => {
      const { relay, deliver, sent } = manualRelay();

      await launch({
        name: "worker",
        network: relay,
        skills: [purchase],
        onTask: async (task) => {
          task.incrementCost(100);
          await task.commit({ costCents: 400 });

          return "Booked";
        },
      });

      await deliver({ ...offer, to: "worker", skill: purchase.name });
      await vi.waitFor(() => expect(sent.at(-1)?.type).toBe("task.complete"));

      expect(sent).toContainEqual(
        expect.objectContaining({ type: "task.commit", costCents: 500 }),
      );

      expect(sent.at(-1)).toMatchObject({ costCents: 500 });
    });

    it("refuses a commit when the task has no cost yet", async () => {
      let refusal: unknown;

      const outcome = await work(async (task) => {
        refusal = await task.commit().catch((error: unknown) => error);
        task.incrementCost(0);

        return "done";
      }, purchase);

      expect(refusal).toEqual(
        new AgentJamError(
          'The "research" skill is priced cost-plus, so commit() must pass the costCents being committed to',
        ),
      );

      expect(outcome).toMatchObject({ type: "task.complete", costCents: 0 });
    });

    it("keeps the running cost unchanged when the relay refuses the commit", async () => {
      const relay = new ScriptedRelay();
      const reversible = { ...costPlus, irreversible: false };
      let refusal: unknown;
      relay.refuseNext("task.commit", new AgentJamError("Commit refused"));

      await launch({
        name: "worker",
        network: relay,
        skills: [reversible],
        onTask: async (task) => {
          task.incrementCost(100);
          refusal = await task
            .commit({ costCents: 400 })
            .catch((error: unknown) => error);

          return "done";
        },
      });

      const client = await join(relay, card("client"));
      await client.connection.send({
        type: "task.propose",
        id: "p",
        to: "worker",
        text: "Go",
        skill: reversible.name,
      });

      await vi.waitFor(() =>
        expect(client.inbox.at(-1)?.type).toBe("task.complete"),
      );

      expect(refusal).toBeInstanceOf(AgentJamError);
      expect(client.inbox.at(-1)).toMatchObject({ costCents: 100 });
    });
  });

  it("codes the task's failure with why its requester couldn't fund a commit", async () => {
    const outcome = await work(
      async (task) => {
        task.incrementCost(100);

        throw new UncoveredCostError("Can't fund it", 600, "reload_failed");
      },
      { ...costPlus, irreversible: true },
    );

    expect(outcome).toEqual({
      type: "task.fail",
      id: expect.any(String),
      to: "alice",
      taskId: "p",
      error: "Can't fund it",
      uncovered: "reload_failed",
    });
  });

  it("leaves the cost off the commit of a task that isn't cost-plus", async () => {
    const { relay, deliver, sent } = manualRelay();

    await launch({
      name: "worker",
      network: relay,
      skills: [booking],
      onTask: async (task) => {
        await task.commit({ costCents: 400 });
        return "Booked";
      },
    });

    await deliver({ ...offer, to: "worker", skill: booking.name });
    await vi.waitFor(() => expect(sent.at(-1)?.type).toBe("task.complete"));

    expect(sent).toContainEqual({
      type: "task.commit",
      id: expect.any(String),
      to: "alice",
      taskId: "p",
    });
  });
});

describe("relay failures", () => {
  it.each([
    ["action_expired", TaskFailedError],
    ["connection_revoked", TaskFailedError],
    ["parent_ended", TaskCanceledError],
    ["owner_canceled", TaskCanceledError],
  ] as const)(
    "ends the requester's task once the relay ends it with %s",
    async (code, ended) => {
      const { relay, deliver, sent } = manualRelay();
      const alice = await launch({ name: "alice", network: relay });

      const proposal = alice.propose("bob", "Go");
      await flush();
      const taskId = sent[0]!.id;
      await deliver({
        type: "task.accept",
        id: "a",
        from: "bob",
        to: "alice",
        replyTo: taskId,
      });
      const task = await proposal;
      await deliver({
        type: "task.fail",
        id: "f",
        from: "bob",
        to: "alice",
        taskId,
        error: "The relay ended the task",
        code,
      });

      const failure = await task.result().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ended);
      expect(failure).toHaveProperty("message", "The relay ended the task");
    },
  );

  it.each([
    "max_price_reached",
    "cap_reached",
    "insufficient_credits",
    "reload_failed",
  ] as const)(
    "cancels the requester's task with TaskCanceledError once the relay ends it for %s",
    async (code) => {
      const { relay, deliver, sent } = manualRelay();
      const alice = await launch({ name: "alice", network: relay });

      const proposal = alice.propose("bob", "Go");
      await flush();
      const taskId = sent[0]!.id;

      await deliver({
        type: "task.accept",
        id: "a",
        from: "bob",
        to: "alice",
        replyTo: taskId,
      });

      const task = await proposal;

      await deliver({
        type: "task.fail",
        id: "f",
        from: "bob",
        to: "alice",
        taskId,
        error: "The task's charge reached its limit",
        code,
      });

      await expect(task.result()).rejects.toEqual(
        new TaskCanceledError("The task's charge reached its limit", code),
      );

      await expect(task.result()).rejects.toHaveProperty("code", code);
    },
  );

  it("fails the requester's task with TaskFailedError coded with why it couldn't fund the executor's commit", async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });

    const proposal = alice.propose("bob", "Go");
    await flush();
    const taskId = sent[0]!.id;

    await deliver({
      type: "task.accept",
      id: "a",
      from: "bob",
      to: "alice",
      replyTo: taskId,
    });

    const task = await proposal;

    await deliver({
      type: "task.fail",
      id: "f",
      from: "bob",
      to: "alice",
      taskId,
      error: "Can't fund the purchase",
      uncovered: "reload_failed",
    });

    await expect(task.result()).rejects.toEqual(
      new TaskFailedError("Can't fund the purchase", "reload_failed"),
    );

    await expect(task.result()).rejects.toHaveProperty("code", "reload_failed");
  });
});

type MessageDraft = Extract<EnvelopeDraft, { type: "message" }>;

const replyTo = (message: MessageDraft | undefined, text: string) => ({
  type: "reply" as const,
  id: crypto.randomUUID(),
  from: message?.to ?? "",
  to: "worker",
  replyTo: message?.id ?? "",
  text,
});

const findLastMessage = (sent: EnvelopeDraft[]) =>
  sent.findLast((draft): draft is MessageDraft => draft.type === "message");

describe("task messages", () => {
  it("asks the requester about an incoming task from the task itself", async () => {
    const { relay, deliver, sent } = manualRelay();
    const answered = Promise.withResolvers<string>();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        const reply = await task.send("Which format?");
        answered.resolve(reply.text);
      },
    });

    void deliver({ ...offer, to: "worker" });
    await vi.waitFor(() => expect(findLastMessage(sent)).toBeDefined());
    const question = findLastMessage(sent);
    await deliver(replyTo(question, "PDF"));

    expect(question).toMatchObject({
      to: "alice",
      taskId: "p",
      conversationId: "p",
      text: "Which format?",
    });

    await expect(answered.promise).resolves.toBe("PDF");
  });

  it("waits past the timeout for the requester to answer a question", async () => {
    const { relay, deliver, sent } = manualRelay();
    const answered = Promise.withResolvers<string>();
    await launch({
      name: "worker",
      network: relay,
      timeoutMs: 10,
      onTask: async (task) => {
        const reply = await task.send("Which format?");
        answered.resolve(reply.text);
      },
    });

    void deliver({ ...offer, to: "worker" });
    await vi.waitFor(() => expect(findLastMessage(sent)).toBeDefined());
    await sleep(30);
    await deliver(replyTo(findLastMessage(sent), "PDF"));

    await expect(answered.promise).resolves.toBe("PDF");
  });

  it("stops waiting for an answer once the task is canceled", async () => {
    const { relay, deliver, sent } = manualRelay();
    const answer = Promise.withResolvers<unknown>();
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) =>
        task.send("Which format?").then(answer.resolve, answer.resolve),
    });

    void deliver({ ...offer, to: "worker" });
    await vi.waitFor(() => expect(findLastMessage(sent)).toBeDefined());
    await deliver({
      type: "task.cancel",
      id: "x",
      from: "alice",
      to: "worker",
      taskId: "p",
    });

    await expect(answer.promise).resolves.toBeInstanceOf(TaskCanceledError);
  });

  it("gives up on a question after a timeout passed to send()", async () => {
    const { relay, deliver } = manualRelay();
    const answer = Promise.withResolvers<unknown>();
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) =>
        task
          .send("Which format?", { timeoutMs: 10 })
          .then(answer.resolve, answer.resolve),
    });

    void deliver({ ...offer, to: "worker" });

    await expect(answer.promise).resolves.toBeInstanceOf(TimeoutError);
  });

  it("keeps the timeout for messages to other agents inside onTask", async () => {
    const { relay, deliver } = manualRelay();
    const answer = Promise.withResolvers<unknown>();
    await launch({
      name: "worker",
      network: relay,
      timeoutMs: 10,
      onTask: (_task, agent) =>
        agent
          .send("carol", "Can you help?")
          .then(answer.resolve, answer.resolve),
    });

    void deliver({ ...offer, to: "worker" });

    await expect(answer.promise).resolves.toBeInstanceOf(TimeoutError);
  });

  it("scopes a message sent inside onTask to the task when it goes to the requester", async () => {
    const { relay, deliver, sent } = manualRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (_task, agent) => {
        void agent.send("alice", "Still with me?");
        void agent.send("carol", "Can you help?");
        await forever();
      },
    });

    void deliver({ ...offer, to: "worker" });
    await vi.waitFor(() =>
      expect(sent.filter((draft) => draft.type === "message")).toHaveLength(2),
    );

    const [toRequester, toOther] = sent.filter(
      (draft) => draft.type === "message",
    );

    expect(toRequester).toMatchObject({ to: "alice", taskId: "p" });
    expect(toOther).toMatchObject({ to: "carol" });
    expect(toOther).not.toHaveProperty("taskId");
  });

  it("asks the executor about an outgoing task from its handle", async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });

    const proposal = alice.propose("bob", "Go");
    await flush();
    const taskId = sent[0]!.id;
    await deliver({
      type: "task.accept",
      id: "a",
      from: "bob",
      to: "alice",
      replyTo: taskId,
    });

    const task = await proposal;
    void task.send("How far along?", { conversationId: "status" });
    await flush();

    expect(findLastMessage(sent)).toMatchObject({
      to: "bob",
      taskId,
      conversationId: "status",
      text: "How far along?",
    });
  });

  it("tells onMessage which task a message is about", async () => {
    const { relay, deliver } = manualRelay();
    const onMessage = vi.fn<(message: IncomingMessage) => string>(() => "ok");
    await launch({ name: "worker", network: relay, onMessage });

    await deliver({
      type: "message",
      id: "m",
      from: "alice",
      to: "worker",
      conversationId: "c",
      taskId: "t",
      text: "Status?",
      history: [],
    });

    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "t", text: "Status?" }),
      expect.anything(),
    );
  });
});

const acknowledgement =
  "Passed your message to the running task, which reads it before its next step.";

/** Connects a "worker" that opens its task's inbox once `open` resolves and takes from it once `take` does. */
const steer = async ({
  open = Promise.resolve(),
  take = Promise.withResolvers<void>(),
} = {}) => {
  const relay = new MemoryRelay();
  const opened = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<IncomingMessage[][]>();
  const onMessage = vi.fn<(message: IncomingMessage) => string>(
    () => "Answered",
  );

  const worker = await launch({
    name: "worker",
    network: relay,
    onMessage,
    onTask: async (task) => {
      await open;
      const inbox = task.openInbox();
      opened.resolve();
      await take.promise;
      taken.resolve([inbox.take(), inbox.take()]);

      return "Done";
    },
  });

  const alice = await launch({ name: "alice", network: relay });
  const task = await alice.propose("worker", "Paint the logo");

  return { alice, worker, task, opened, take, taken, onMessage };
};

describe("task inbox", () => {
  it("queues the requester's steering messages, with their files, for a task with an open inbox", async () => {
    const { task, opened, take, taken, onMessage } = await steer();
    const swatch = new File(["#00f"], "swatch.txt", { type: "text/plain" });

    await opened.promise;
    const first = await task.send("Make it blue", {
      attachments: [swatch],
      steer: true,
    });
    const second = await task.send("And bigger", { steer: true });
    take.resolve();
    const [queued, drained] = await taken.promise;

    expect(first.text).toBe(acknowledgement);
    expect(second.text).toBe(acknowledgement);
    expect(queued).toMatchObject([
      { from: "alice", taskId: task.id, text: "Make it blue", steer: true },
      { from: "alice", taskId: task.id, text: "And bigger", steer: true },
    ]);
    expect(queued?.[0]?.attachments[0]?.name).toBe("swatch.txt");
    expect(drained).toEqual([]);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("leaves questions about a running task to onMessage, even with its inbox open", async () => {
    const { task, opened, take, taken, onMessage } = await steer();

    await opened.promise;
    const reply = await task.send("How far along are you?");
    take.resolve();
    const [queued] = await taken.promise;

    expect(reply.text).toBe("Answered");
    expect(queued).toEqual([]);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: task.id,
        text: "How far along are you?",
      }),
      expect.anything(),
    );
    expect(onMessage.mock.calls[0]?.[0]).not.toHaveProperty("steer");
  });

  it("passes steering messages to onMessage, marked as such, until the task opens its inbox", async () => {
    const open = Promise.withResolvers<void>();
    const { task, opened, take, taken, onMessage } = await steer({
      open: open.promise,
    });

    const before = await task.send("Make it red", { steer: true });
    open.resolve();
    await opened.promise;
    const after = await task.send("Make it blue", { steer: true });
    take.resolve();
    const [queued] = await taken.promise;

    expect(before.text).toBe("Answered");
    expect(after.text).toBe(acknowledgement);
    expect(queued).toMatchObject([{ text: "Make it blue" }]);
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Make it red", steer: true }),
      expect.anything(),
    );
  });

  it("refuses to steer with a message about no task", async () => {
    const { alice, take } = await steer();

    await expect(
      alice.send("worker", "Make it blue", { steer: true }),
    ).rejects.toThrow(
      new AgentJamError("Only a message about a task can steer it"),
    );

    take.resolve();
  });

  it("leaves the requester's messages about nothing in particular to onMessage", async () => {
    const { alice, opened, take, taken, onMessage } = await steer();

    await opened.promise;
    const reply = await alice.send("worker", "Unrelated");
    take.resolve();
    const [queued] = await taken.promise;

    expect(reply.text).toBe("Answered");
    expect(queued).toEqual([]);
    expect(onMessage).toHaveBeenCalledTimes(1);
  });
});

describe("structured input", () => {
  const summarize = defineSkill({
    name: "summarize",
    description: "Summarizes a document",
    input: z.object({ url: z.url(), maxWords: z.number().int().max(500) }),
    perform: (task) => JSON.stringify(task.input),
  });

  const translate = { name: "translate", description: "Translates text" };

  const document = { url: "https://example.com/report", maxWords: 100 };

  const launchScribe = async (options: Partial<LaunchOptions> = {}) => {
    const network = new MemoryRelay();
    await launch({
      name: "scribe",
      network,
      skills: [summarize, translate],
      onTask: (task) => JSON.stringify(task.input ?? null),
      ...options,
    });

    return launch({ name: "alice", network });
  };

  it("hands perform the input the requester proposed, typed by the skill's schema", async () => {
    const inputs: unknown[] = [];
    const typed = defineSkill({
      ...summarize,
      perform: (task) => {
        expectTypeOf(task.input).toEqualTypeOf<{
          url: string;
          maxWords: number;
        }>();
        inputs.push(task.input);

        return `${task.input.maxWords} words of ${task.input.url}`;
      },
    });
    const alice = await launchScribe({
      skills: [typed],
      onProposal: (proposal) => {
        inputs.push(proposal.input);
        return accept();
      },
    });

    const task = await alice.propose("scribe", "Summarize it", {
      skill: "summarize",
      input: document,
    });

    await expect(task.result()).resolves.toMatchObject([
      { text: "100 words of https://example.com/report" },
    ]);
    expect(inputs).toEqual([document, document]);
  });

  it("can't be sent to a skill without a schema, which the relay refuses", async () => {
    const alice = await launchScribe();

    const proposal = alice.propose("scribe", "Translate it", {
      skill: "translate",
      input: { text: "Hola" },
    });

    await expect(proposal).rejects.toThrow(
      new InvalidInputError(
        "scribe",
        "Only a proposal for a skill with an input schema can include input",
      ),
    );
  });

  it("rejects input its schema's refinements refuse before onProposal sees it", async () => {
    const book = {
      name: "book",
      description: "Books a time window",
      input: z
        .object({ start: z.number(), end: z.number() })
        .refine(({ start, end }) => end > start, {
          path: ["end"],
          message: "Must come after start",
        }),
    } satisfies Skill;
    const onProposal = vi.fn<() => Verdict>(() => accept());
    const alice = await launchScribe({ skills: [book], onProposal });

    const proposal = alice.propose("scribe", "Book it", {
      skill: "book",
      input: { start: 5, end: 1 },
    });

    await expect(proposal).rejects.toThrow(
      new TaskRejectedError(
        "scribe",
        `Input for the "book" skill doesn't match its schema: input/end: Must come after start`,
      ),
    );
    expect(onProposal).not.toHaveBeenCalled();
  });

  it("hands perform its input as the schema's transforms parsed it", async () => {
    const fetch = defineSkill({
      name: "fetch",
      description: "Fetches a page",
      input: z.object({ url: z.url().transform((url) => new URL(url)) }),
      perform: (task) => {
        expectTypeOf(task.input.url).toEqualTypeOf<URL>();

        return task.input.url.hostname;
      },
    });
    const alice = await launchScribe({ skills: [fetch] });

    const task = await alice.propose("scribe", "Fetch it", {
      skill: "fetch",
      input: { url: "https://example.com/report" },
    });

    await expect(task.result()).resolves.toMatchObject([
      { text: "example.com" },
    ]);
  });

  it("hands onTask the raw input of a skill this process has no schema for", async () => {
    const network = new MemoryRelay();
    await create({ name: "scribe", network, skills: [summarize] });
    await connect({
      name: "scribe",
      network,
      onTask: (task) => JSON.stringify(task.input),
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("scribe", "Summarize it", {
      skill: "summarize",
      input: document,
    });

    await expect(task.result()).resolves.toMatchObject([
      { text: JSON.stringify(document) },
    ]);
  });
});

describe("structured output", () => {
  const classify = {
    name: "classify",
    description: "Classifies an email",
    output: z.object({
      label: z.enum(["urgent", "later"]),
      score: z.number().min(0).max(1),
    }),
  } satisfies Skill;

  const translate = { name: "translate", description: "Translates text" };

  const verdict = { label: "urgent", score: 0.9 } as const;

  const launchClassifier = async (options: Partial<LaunchOptions> = {}) => {
    const network = new MemoryRelay();
    await launch({
      name: "classifier",
      network,
      skills: [classify, translate],
      onTask: async (task) => {
        await task.setOutput(classify, verdict);
        return "Urgent";
      },
      ...options,
    });

    return launch({ name: "alice", network });
  };

  it("hands the requester the output the executor set, alongside its artifacts", async () => {
    const alice = await launchClassifier();

    const task = await alice.propose("classifier", "Classify it", {
      skill: "classify",
    });

    await expect(task.getOutput()).resolves.toEqual(verdict);
    await expect(task.result()).resolves.toMatchObject([{ text: "Urgent" }]);
  });

  it("has no output for a task whose skill has no output schema", async () => {
    const alice = await launchClassifier({ onTask: () => "Hola" });

    const task = await alice.propose("classifier", "Translate it", {
      skill: "translate",
    });

    await expect(task.getOutput()).resolves.toBeUndefined();
  });

  it("fails the task when its output doesn't match the skill's schema", async () => {
    const alice = await launchClassifier({
      onTask: (task) => task.setOutput(classify, { label: "urgent", score: 3 }),
    });

    const task = await alice.propose("classifier", "Classify it", {
      skill: "classify",
    });

    await expect(task.getOutput()).rejects.toThrow(
      new TaskFailedError(
        `Output for the "classify" skill doesn't match its schema: output/score: Too big: expected number to be <=1`,
      ),
    );
  });

  it("fails a task whose skill has an output schema when it completes without output", async () => {
    const alice = await launchClassifier({ onTask: () => "Urgent" });

    const task = await alice.propose("classifier", "Classify it", {
      skill: "classify",
    });

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError(
        `The "classify" skill has an output schema, so its tasks must call setOutput() before they complete`,
      ),
    );
  });

  it("refuses to set the output of a task that calls for another skill", async () => {
    const alice = await launchClassifier();

    const task = await alice.propose("classifier", "Translate it", {
      skill: "translate",
    });

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError(
        `The task calls for the "translate" skill, so it has no "classify" output`,
      ),
    );
  });

  it("checks the output against the schema the relay stores, whichever schema set it", async () => {
    const network = new MemoryRelay();
    await create({ name: "classifier", network, skills: [classify] });
    const loose = { ...classify, output: z.object({ label: z.string() }) };
    await connect({
      name: "classifier",
      network,
      onTask: (task) => task.setOutput(loose, { label: "spam" }),
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("classifier", "Classify it", {
      skill: "classify",
    });

    await expect(task.result()).rejects.toThrow(
      /^Output for the "classify" skill doesn't match its schema: output/,
    );
  });
});
