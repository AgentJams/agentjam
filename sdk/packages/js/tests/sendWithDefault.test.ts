import { describe, expect, it } from "vitest";
import type { Agent, IncomingTask, MessageReply } from "../src/index.js";
import { MemoryRelay, TaskCanceledError } from "../src/index.js";
import { launch, type LaunchOptions, sleep } from "./helpers.js";

type Answer = MessageReply | string;

/**
 * Connects a "writer" whose tasks `ask` their requester, and an "alice" set up by `requester`, along with
 * what the first task's question resolved with or threw.
 */
const askAlice = async (
  requester: Omit<LaunchOptions, "name" | "network"> = {},
  ask: (task: IncomingTask) => Promise<Answer> = (task) =>
    task.sendWithDefault("Formal or casual?", 20, "casual"),
) => {
  const network = new MemoryRelay();
  const answer = Promise.withResolvers<unknown>();
  await launch({
    name: "writer",
    network,
    onTask: (task) => ask(task).then(answer.resolve, answer.resolve),
  });

  const alice = await launch({ ...requester, name: "alice", network });

  return { alice, answer: answer.promise };
};

const proposeWriting = (alice: Agent) =>
  alice.propose("writer", "Write a toast");

describe("sendWithDefault()", () => {
  it("resolves with the requester's reply when one comes in time", async () => {
    const { alice, answer } = await askAlice({ onMessage: () => "Formal" });

    await proposeWriting(alice);

    await expect(answer).resolves.toMatchObject({ text: "Formal" });
  });

  it("resolves with the fallback once the reply takes longer than the timeout", async () => {
    const { alice, answer } = await askAlice({
      onMessage: () => new Promise<string>(() => {}),
    });

    await proposeWriting(alice);

    await expect(answer).resolves.toBe("casual");
  });

  it("resolves with the fallback once the session that proposed the task is gone", async () => {
    const { alice, answer } = await askAlice(
      { onMessage: () => "Formal" },
      async (task) => {
        await sleep(10);

        return task.sendWithDefault("Formal or casual?", 1000, "casual");
      },
    );

    await proposeWriting(alice);
    await alice.close();

    await expect(answer).resolves.toBe("casual");
  });

  it("resolves with the fallback once the requester's onMessage throws", async () => {
    const { alice, answer } = await askAlice({
      onMessage: () => {
        throw new Error("database is down");
      },
    });

    await proposeWriting(alice);

    await expect(answer).resolves.toBe("casual");
  });

  it("resolves with the fallback once a question passed up the chain finds the session at its top gone", async () => {
    const network = new MemoryRelay();
    const left = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<unknown>();
    await launch({
      name: "translator",
      network,
      onTask: async (task) => {
        await left.promise;
        await task
          .sendWithDefault("Formal or casual?", 1000, "casual")
          .then(answer.resolve, answer.resolve);
      },
    });

    await launch({
      name: "planner",
      network,
      onTask: async (task, agent) => {
        await (await agent.propose("translator", task.text)).result();
      },
    });
    const alice = await launch({ name: "alice", network });

    await alice.propose("planner", "Translate this");
    await sleep(10);
    await alice.close();
    left.resolve();

    await expect(answer.promise).resolves.toBe("casual");
  });

  it("throws the task's abort reason once the task is canceled", async () => {
    const { alice, answer } = await askAlice(
      { onMessage: () => new Promise<string>(() => {}) },
      (task) => task.sendWithDefault("Formal or casual?", 1000, "casual"),
    );

    const task = await proposeWriting(alice);
    await task.cancel("Never mind");

    await expect(answer).resolves.toBeInstanceOf(TaskCanceledError);
  });

  it("throws any other error", async () => {
    const failure = new Error("stopped");
    const { alice, answer } = await askAlice(
      { onMessage: () => new Promise<string>(() => {}) },
      (task) =>
        task.sendWithDefault("Formal or casual?", 1000, "casual", {
          signal: AbortSignal.abort(failure),
        }),
    );

    await proposeWriting(alice);

    await expect(answer).resolves.toBe(failure);
  });
});
