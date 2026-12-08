import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ConnectOptions,
  EnvelopeDraft,
  IncomingTask,
  OutgoingTask,
  Relay,
  Skill,
} from "../src/index.js";
import {
  create,
  MemoryRelay,
  ReassignedError,
  TaskFailedError,
} from "../src/index.js";
import { aborted, launch, manualRelay, sleep } from "./helpers.js";

type TaskHandler = NonNullable<ConnectOptions["onTask"]>;

const translate: Skill = {
  name: "translate",
  description: "Translates a text",
  resumable: true,
};

const forever = () => new Promise<string>(() => {});

const describeAttempt = (task: IncomingTask) =>
  `Attempt ${task.attempt}, ${task.resumed ? "resumed" : "fresh"}`;

const textOf = async (task: { result: () => Promise<unknown[]> }) => {
  const [artifact] = (await task.result()) as { text?: string }[];
  return artifact?.text;
};

const resumed = (fields: object = {}) =>
  ({
    type: "task.propose",
    id: "t",
    from: "alice",
    to: "bob",
    text: "Translate",
    skill: "translate",
    resumed: true,
    attempt: 2,
    ...fields,
  }) as const;

const proposed = {
  type: "task.propose",
  id: "t",
  from: "alice",
  to: "bob",
  text: "Translate",
  skill: "translate",
} as const;

const recurred = (fields: object = {}) =>
  ({
    type: "task.recur",
    id: "s:1:recur",
    from: "alice",
    to: "bob",
    scheduleId: "s",
    taskId: "s:1",
    run: 1,
    text: "Translate",
    skill: "translate",
    ...fields,
  }) as const;

const isTaskTraffic = (envelope: EnvelopeDraft) =>
  envelope.type.startsWith("task.") || envelope.type === "message";

/** A manual relay that refuses every task envelope and message as reassigned once the test calls `reassign()`. */
const reassigningRelay = () => {
  const manual = manualRelay();
  let reassigned = false;
  const relay: Relay = {
    ...manual.relay,
    connect: async (...args) => {
      const connection = await manual.relay.connect(...args);
      return {
        ...connection,
        send: async (envelope) => {
          if (reassigned && isTaskTraffic(envelope)) {
            throw new ReassignedError("Task t moved to another session");
          }

          await connection.send(envelope);
        },
      };
    },
  };

  return { ...manual, relay, reassign: () => (reassigned = true) };
};

/** Connects "bob" with a resumable skill to a relay the test drives by hand. */
const launchBob = async (onTask: TaskHandler) => {
  const manual = reassigningRelay();
  const onError = vi.fn<(error: unknown) => void>();
  const bob = await launch({
    name: "bob",
    network: manual.relay,
    skills: [translate],
    onTask,
    onError,
  });

  return { ...manual, bob, onError };
};

const typesOf = (sent: EnvelopeDraft[]) => sent.map(({ type }) => type);

describe("resumed proposals", () => {
  it("runs a resumed task without a verdict, telling it which attempt it is", async () => {
    const { deliver, sent } = await launchBob(describeAttempt);

    void deliver(resumed());

    await vi.waitFor(() => expect(typesOf(sent)).toContain("task.complete"));
    expect(typesOf(sent)).not.toContain("task.accept");
    expect(sent).toContainEqual(
      expect.objectContaining({ type: "task.artifact", taskId: "t" }),
    );
  });

  it("numbers a fresh task's first attempt 1", async () => {
    const seen = Promise.withResolvers<IncomingTask>();
    const { deliver } = await launchBob((task) => {
      seen.resolve(task);
      return "done";
    });

    void deliver(proposed);

    const task = await seen.promise;
    expect(task.attempt).toBe(1);
    expect(task.resumed).toBe(false);
  });

  it("ignores a repeat of an attempt it's already running", async () => {
    const onTask = vi.fn<TaskHandler>(forever);
    const { deliver } = await launchBob(onTask);

    void deliver(resumed());
    void deliver(resumed());
    await sleep(10);

    expect(onTask).toHaveBeenCalledOnce();
  });

  it("abandons an older attempt for a later one, aborting it as reassigned", async () => {
    const onTask = vi.fn<TaskHandler>(forever);
    const { deliver } = await launchBob(onTask);

    void deliver(resumed());
    await vi.waitFor(() => expect(onTask).toHaveBeenCalledOnce());
    void deliver(resumed({ attempt: 3 }));
    await vi.waitFor(() => expect(onTask).toHaveBeenCalledTimes(2));

    const [older] = onTask.mock.calls[0]!;
    expect(older.signal.reason).toBeInstanceOf(ReassignedError);
    expect(onTask.mock.calls[1]![0].attempt).toBe(3);
  });

  it("follows the children a resumed task delegated, handing them back when it proposes them again", async () => {
    const lookup = Promise.withResolvers<string | undefined>();
    const { deliver, sent } = await launchBob(async (_task, agent) => {
      const child = await agent.propose("carol", "Look it up", {
        idempotencyKey: "c1",
      });

      lookup.resolve(await textOf(child));
      return "done";
    });

    void deliver(resumed({ children: [{ to: "carol", id: "c1" }] }));

    await vi.waitFor(() =>
      expect(sent).toContainEqual(
        expect.objectContaining({
          type: "task.reattach",
          to: "carol",
          taskId: "c1",
        }),
      ),
    );

    await deliver({
      type: "task.update",
      id: "u1",
      from: "carol",
      to: "bob",
      taskId: "c1",
      text: "Halfway",
    });

    await deliver({
      type: "task.accept",
      id: "a1",
      from: "carol",
      to: "bob",
      replyTo: "c1",
    });

    await deliver({
      type: "task.artifact",
      id: "r1",
      from: "carol",
      to: "bob",
      taskId: "c1",
      artifactId: "x",
      kind: "text",
      chunk: "the glossary",
      last: true,
    });

    await deliver({
      type: "task.complete",
      id: "c",
      from: "carol",
      to: "bob",
      taskId: "c1",
    });

    await expect(lookup.promise).resolves.toBe("the glossary");
    expect(typesOf(sent)).not.toContain("task.cancel");
  });

  it("leaves a resumable task for another session when it closes, but fails the others", async () => {
    const { deliver, sent, bob } = await launchBob(forever);
    void deliver(resumed());
    void deliver({
      type: "task.propose",
      id: "u",
      from: "alice",
      to: "bob",
      text: "Proofread",
    });
    await vi.waitFor(() => expect(typesOf(sent)).toContain("task.accept"));

    await bob.close();

    expect(sent.filter(({ type }) => type === "task.fail")).toEqual([
      expect.objectContaining({ taskId: "u" }),
    ]);
  });
});

describe("resumed runs", () => {
  it("runs a resumed run as its attempt, following the tasks it delegated", async () => {
    const { deliver, sent } = await launchBob(describeAttempt);

    void deliver(
      recurred({
        resumed: true,
        attempt: 2,
        children: [{ to: "carol", id: "c1" }],
      }),
    );

    await vi.waitFor(() => expect(typesOf(sent)).toContain("task.complete"));
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "task.reattach",
        to: "carol",
        taskId: "c1",
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "task.artifact",
        taskId: "s:1",
        chunk: "Attempt 2, resumed",
      }),
    );
  });

  it("abandons the fresh attempt it's running for the resumed one, aborting it as reassigned", async () => {
    const onTask = vi.fn<TaskHandler>(forever);
    const { deliver } = await launchBob(onTask);

    void deliver(recurred());
    await vi.waitFor(() => expect(onTask).toHaveBeenCalledOnce());
    void deliver(recurred({ resumed: true, attempt: 2 }));
    await vi.waitFor(() => expect(onTask).toHaveBeenCalledTimes(2));

    const [fresh] = onTask.mock.calls[0]!;
    const [resumedRun] = onTask.mock.calls[1]!;
    expect(fresh.attempt).toBe(1);
    expect(fresh.signal.reason).toBeInstanceOf(ReassignedError);
    expect(resumedRun).toMatchObject({ attempt: 2, resumed: true });
  });

  it("ignores a repeat of a resumed run's attempt it's already running", async () => {
    const onTask = vi.fn<TaskHandler>(forever);
    const { deliver } = await launchBob(onTask);

    void deliver(recurred({ resumed: true, attempt: 2 }));
    void deliver(recurred({ resumed: true, attempt: 2 }));
    await sleep(10);

    expect(onTask).toHaveBeenCalledOnce();
  });

  it("leaves a run of a resumable skill for another session when it closes", async () => {
    const onTask = vi.fn<TaskHandler>(forever);
    const { deliver, sent, bob } = await launchBob(onTask);
    void deliver(recurred());
    await vi.waitFor(() => expect(onTask).toHaveBeenCalledOnce());

    await bob.close();

    expect(typesOf(sent)).not.toContain("task.fail");
    expect(onTask.mock.calls[0]![0].handedOver).toBe(true);
  });
});

describe("fencing", () => {
  it("aborts a task's signal as reassigned once the relay refuses its update", async () => {
    const gate = Promise.withResolvers<void>();
    const refusal = Promise.withResolvers<unknown>();
    const seen = Promise.withResolvers<IncomingTask>();
    const { deliver, sent, reassign, onError } = await launchBob(
      async (task) => {
        seen.resolve(task);
        await gate.promise;
        refusal.resolve(await task.update("Halfway").catch((error) => error));
        return "done";
      },
    );

    void deliver(resumed());
    const task = await seen.promise;
    const before = sent.length;
    reassign();
    gate.resolve();

    expect(await refusal.promise).toBeInstanceOf(ReassignedError);
    await vi.waitFor(() => expect(task.signal.aborted).toBe(true));
    expect(task.signal.reason).toBeInstanceOf(ReassignedError);

    await sleep(10);
    expect(sent.slice(before)).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("sends nothing more for a task once the relay refuses an artifact of it", async () => {
    const gate = Promise.withResolvers<void>();
    const { deliver, sent, reassign, onError } = await launchBob(
      async (task) => {
        await gate.promise;
        await task.deliver("A draft").catch(() => {});
        return "The translation";
      },
    );

    void deliver(resumed());
    await sleep(10);
    reassign();
    gate.resolve();
    await sleep(10);

    expect(typesOf(sent)).not.toContain("task.complete");
    expect(typesOf(sent)).not.toContain("task.fail");
    expect(onError).not.toHaveBeenCalled();
  });

  it("abandons a task whose question the relay refuses because the task moved", async () => {
    const seen = Promise.withResolvers<IncomingTask>();
    const asked = Promise.withResolvers<unknown>();
    const { deliver, reassign } = await launchBob(async (task) => {
      seen.resolve(task);
      await sleep(10);
      asked.resolve(await task.send("Formal or casual?").catch((e) => e));
      return "done";
    });

    void deliver(resumed());
    const task = await seen.promise;
    reassign();

    expect(await asked.promise).toBeInstanceOf(ReassignedError);
    await vi.waitFor(() =>
      expect(task.signal.reason).toBeInstanceOf(ReassignedError),
    );
  });

  it("aborts a fresh task the same way once it moved", async () => {
    const seen = Promise.withResolvers<IncomingTask>();
    const { deliver, reassign, sent } = await launchBob(async (task) => {
      seen.resolve(task);
      await aborted(task.signal);
      return "done";
    });

    void deliver(proposed);
    const task = await seen.promise;
    await vi.waitFor(() => expect(typesOf(sent)).toContain("task.accept"));
    reassign();

    await expect(task.update("Halfway")).rejects.toBeInstanceOf(
      ReassignedError,
    );

    expect(task.signal.reason).toBeInstanceOf(ReassignedError);
  });
});

describe("handedOver", () => {
  it("is set on an attempt a later one replaced, and not on the later one", async () => {
    const onTask = vi.fn<TaskHandler>(forever);
    const { deliver } = await launchBob(onTask);

    void deliver(resumed());
    await vi.waitFor(() => expect(onTask).toHaveBeenCalledOnce());
    void deliver(resumed({ attempt: 3 }));
    await vi.waitFor(() => expect(onTask).toHaveBeenCalledTimes(2));

    expect(onTask.mock.calls[0]![0].handedOver).toBe(true);
    expect(onTask.mock.calls[1]![0].handedOver).toBe(false);
  });

  it("is set by the time finally runs on a resumable task close() leaves to move, but not on one it fails", async () => {
    const handedOver = new Map<string, boolean>();
    const { deliver, sent, bob } = await launchBob(async (task) => {
      try {
        await aborted(task.signal);
      } finally {
        handedOver.set(task.id, task.handedOver);
      }
    });

    void deliver(resumed());
    void deliver({
      type: "task.propose",
      id: "u",
      from: "alice",
      to: "bob",
      text: "Proofread",
    });
    await vi.waitFor(() => expect(typesOf(sent)).toContain("task.accept"));
    await bob.close();

    await vi.waitFor(() => expect(handedOver.size).toBe(2));
    expect(Object.fromEntries(handedOver)).toEqual({ t: true, u: false });
  });

  it("is set once the relay refuses a task's update as reassigned", async () => {
    const seen = Promise.withResolvers<IncomingTask>();
    const { deliver, reassign } = await launchBob(async (task) => {
      seen.resolve(task);
      await aborted(task.signal);
    });

    void deliver(resumed());
    const task = await seen.promise;
    reassign();
    await task.update("Halfway").catch(() => {});

    expect(task.handedOver).toBe(true);
  });

  it("stays unset on a canceled task", async () => {
    const seen = Promise.withResolvers<IncomingTask>();
    const { deliver } = await launchBob(async (task) => {
      seen.resolve(task);
      await aborted(task.signal);
    });

    void deliver(resumed());
    const task = await seen.promise;
    await deliver({
      type: "task.cancel",
      id: "c",
      from: "alice",
      to: "bob",
      taskId: "t",
    });

    expect(task.signal.aborted).toBe(true);
    expect(task.handedOver).toBe(false);
  });
});

/** Connects another session of "bob", with resumable `skill`, creating the agent if it doesn't exist yet. */
const connectBob = async (
  network: MemoryRelay,
  onTask: TaskHandler,
  skill = translate,
) => {
  const handle = await create({
    name: "bob",
    skills: [skill],
    network,
    upsert: true,
  });

  return handle.connect({ onTask });
};

describe("resumable tasks on a MemoryRelay", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("move from a closing session to the agent's next one, resumed as their next attempt", async () => {
    const network = new MemoryRelay();
    const started = Promise.withResolvers<void>();
    const handedOver = Promise.withResolvers<boolean>();
    const first = await connectBob(network, async (task) => {
      started.resolve();
      try {
        await aborted(task.signal);
      } finally {
        handedOver.resolve(task.handedOver);
      }
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("bob", "Translate", {
      skill: "translate",
    });
    await started.promise;
    await first.close();
    await connectBob(network, describeAttempt);

    await expect(textOf(task)).resolves.toBe("Attempt 2, resumed");
    await expect(handedOver.promise).resolves.toBe(true);
  });

  it("move from a draining session once the agent's next one connects, which refuses the old attempt's work as reassigned", async () => {
    const network = new MemoryRelay();
    const seen = Promise.withResolvers<IncomingTask>();
    const first = await connectBob(network, async (task) => {
      seen.resolve(task);
      await aborted(task.signal);
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("bob", "Translate", {
      skill: "translate",
    });
    const old = await seen.promise;
    const draining = first.drain({ deadlineMs: 1_000 });
    await connectBob(network, describeAttempt);

    await expect(textOf(task)).resolves.toBe("Attempt 2, resumed");
    await expect(old.update("Halfway")).rejects.toBeInstanceOf(ReassignedError);
    expect(old.handedOver).toBe(true);

    await draining;
    await first.close();
  });

  it("go to a session that isn't draining when they're new", async () => {
    const network = new MemoryRelay();
    const first = await connectBob(network, () => "First session");
    await connectBob(network, () => "Second session");
    const alice = await launch({ name: "alice", network });

    await first.drain({ deadlineMs: 1_000 });
    const task = await alice.propose("bob", "Translate", {
      skill: "translate",
    });

    await expect(textOf(task)).resolves.toBe("Second session");
  });

  it("fail once their session closes after they moved 3 times", async () => {
    const network = new MemoryRelay();
    const attempts: number[] = [];
    const runAttempt: TaskHandler = async (task) => {
      attempts.push(task.attempt);
      await aborted(task.signal);
    };
    let session = await connectBob(network, runAttempt);
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("bob", "Translate", {
      skill: "translate",
    });
    for (const attempt of [1, 2, 3]) {
      await vi.waitFor(() => expect(attempts).toHaveLength(attempt));
      await session.close();
      session = await connectBob(network, runAttempt);
    }
    await vi.waitFor(() => expect(attempts).toEqual([1, 2, 3, 4]));
    await session.close();

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError("bob disconnected"),
    );
  });

  it("stay with their session once they commit to an irreversible action", async () => {
    const network = new MemoryRelay();
    const committed = Promise.withResolvers<void>();
    const book = { ...translate, name: "book", irreversible: true };
    const first = await connectBob(
      network,
      async (task) => {
        await task.commit();
        committed.resolve();
        await aborted(task.signal);
      },
      book,
    );
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("bob", "Book", { skill: "book" });
    await committed.promise;
    await first.close();

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError("bob disconnected"),
    );
  });

  it("include the runs of a resumable skill's schedule, which move to the agent's next session as their next attempt", async () => {
    vi.useFakeTimers({ now: new Date("2026-01-05T08:00:00Z") });
    const network = new MemoryRelay();
    const started = Promise.withResolvers<void>();
    const first = await connectBob(network, async (task) => {
      started.resolve();
      await aborted(task.signal);
    });
    const alice = await launch({ name: "alice", network });
    const schedule = await alice.schedule("bob", "Translate", {
      cron: { expression: "0 9 * * *" },
      skill: "translate",
    });
    const runs = schedule.runs()[Symbol.asyncIterator]();

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await started.promise;
    await connectBob(network, describeAttempt);
    await first.close();
    const run = await runs.next();

    await expect(textOf(run.value as OutgoingTask)).resolves.toBe(
      "Attempt 2, resumed",
    );
  });

  it("fail once their session closes when their skill isn't resumable", async () => {
    const network = new MemoryRelay();
    const started = Promise.withResolvers<void>();
    const first = await launch({
      name: "bob",
      network,
      onTask: async (task) => {
        started.resolve();
        await aborted(task.signal);
      },
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("bob", "Proofread");
    await started.promise;
    await first.close();

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError("bob disconnected"),
    );
  });
});
