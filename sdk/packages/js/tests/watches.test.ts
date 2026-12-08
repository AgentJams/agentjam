import { describe, expect, it, vi } from "vitest";
import type { IncomingTask, TaskOutcome } from "../src/index.js";
import {
  accept,
  AgentJamError,
  MemoryRelay,
  reject,
  TaskFailedError,
  TaskRejectedError,
} from "../src/index.js";
import { launch } from "./helpers.js";

const launchPair = async (
  onTask: (task: IncomingTask) => string | Promise<string>,
) => {
  const relay = new MemoryRelay();
  const resolved: TaskOutcome[][] = [];
  const onWatchResolved = vi.fn<(outcomes: TaskOutcome[]) => void>(
    (outcomes) => {
      resolved.push(outcomes);
    },
  );

  await launch({
    name: "worker",
    network: relay,
    onTask,
    onProposal: ({ text }) => (text === "Refuse" ? reject("No") : accept()),
  });

  const alice = await launch({
    name: "alice",
    network: relay,
    onWatchResolved,
  });

  return { alice, resolved, onWatchResolved };
};

describe("watched tasks", () => {
  it("reports a watched task's outcome once it ends", async () => {
    const { alice, onWatchResolved } = await launchPair(({ text }) => text);

    const task = await alice.propose("worker", "Hello", { watch: true });
    await task.result();

    await vi.waitFor(() => expect(onWatchResolved).toHaveBeenCalledOnce());
    expect(onWatchResolved).toHaveBeenCalledWith(
      [
        {
          taskId: task.id,
          agent: "worker",
          status: "completed",
          artifacts: [expect.objectContaining({ type: "text", text: "Hello" })],
        },
      ],
      alice,
    );
  });

  it("reports a group once its last task ends, counting a declined proposal as failed", async () => {
    const finish = Promise.withResolvers<string>();
    const { alice, resolved } = await launchPair(({ text }) =>
      text === "Slow" ? finish.promise : Promise.reject(new Error("Broke")),
    );

    const slow = await alice.propose("worker", "Slow", { watch: "batch" });
    const broken = await alice.propose("worker", "Break", { watch: "batch" });
    await expect(
      alice.propose("worker", "Refuse", { watch: "batch" }),
    ).rejects.toThrow(TaskRejectedError);
    await expect(broken.result()).rejects.toThrow(TaskFailedError);

    expect(resolved).toEqual([]);

    finish.resolve("Done");
    await slow.result();

    await vi.waitFor(() => expect(resolved).toHaveLength(1));
    expect(resolved[0]?.map(({ status }) => status).toSorted()).toEqual([
      "completed",
      "failed",
      "failed",
    ]);
    expect(resolved[0]?.find(({ taskId }) => taskId === broken.id)).toEqual({
      taskId: broken.id,
      agent: "worker",
      status: "failed",
      error: expect.any(TaskFailedError),
    });
  });

  it("keeps separate groups apart and leaves unwatched tasks out", async () => {
    const { alice, resolved } = await launchPair(({ text }) => text);

    const first = await alice.propose("worker", "One", { watch: "first" });
    const second = await alice.propose("worker", "Two", { watch: "second" });
    const unwatched = await alice.propose("worker", "Three", { watch: false });
    await Promise.all([first.result(), second.result(), unwatched.result()]);

    await vi.waitFor(() => expect(resolved).toHaveLength(2));
    expect(
      resolved.map((outcomes) => outcomes.map(({ taskId }) => taskId)),
    ).toEqual(expect.arrayContaining([[first.id], [second.id]]));
  });

  it("reports a repeated proposal of a watched task once", async () => {
    const { alice, onWatchResolved } = await launchPair(({ text }) => text);
    const options = { watch: "batch", idempotencyKey: "same" };

    const task = await alice.propose("worker", "Hello", options);
    await alice.propose("worker", "Hello", options);
    await task.result();

    await vi.waitFor(() => expect(onWatchResolved).toHaveBeenCalledOnce());
    expect(onWatchResolved.mock.calls[0]?.[0]).toHaveLength(1);
  });

  it("passes a handler's failure to onError", async () => {
    const relay = new MemoryRelay();
    const onError = vi.fn<(error: unknown) => void>();
    await launch({ name: "worker", network: relay, onTask: () => "Done" });
    const alice = await launch({
      name: "alice",
      network: relay,
      onError,
      onWatchResolved: () => {
        throw new Error("handler broke");
      },
    });

    const task = await alice.propose("worker", "Hello", { watch: true });
    await task.result();

    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(new Error("handler broke")),
    );
  });

  it("refuses to watch a task without onWatchResolved", async () => {
    const relay = new MemoryRelay();
    await launch({ name: "worker", network: relay, onTask: () => "Done" });
    const alice = await launch({ name: "alice", network: relay });

    await expect(
      alice.propose("worker", "Hello", { watch: "batch" }),
    ).rejects.toThrow("Pass onWatchResolved to connect()");
    await expect(
      alice.propose("worker", "Hello", { watch: false }),
    ).resolves.toMatchObject({ to: "worker" });
  });
});

describe("listTasks", () => {
  it("refuses on a relay that doesn't list tasks", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });

    await expect(alice.listTasks()).rejects.toThrow(AgentJamError);
    await expect(alice.listTasks()).rejects.toThrow(
      "This relay doesn't list tasks",
    );
  });
});
