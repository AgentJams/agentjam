import { describe, expect, it } from "vitest";
import type { IncomingTask } from "../src/index.js";
import {
  MemoryRelay,
  MessageFailedError,
  MessagesNotAcceptedError,
} from "../src/index.js";
import { aborted, flush, launch, manualRelay } from "./helpers.js";

const refusal =
  '"alice" doesn\'t take messages, so propose a task to it instead';

/** Connects a "writer" whose tasks `ask` their requester, and an "alice" without `onMessage`, along with what the first task's question resolved with or threw. */
const askAlice = async (ask: (task: IncomingTask) => Promise<unknown>) => {
  const network = new MemoryRelay();
  const answer = Promise.withResolvers<unknown>();
  await launch({
    name: "writer",
    network,
    onTask: (task) => ask(task).then(answer.resolve, answer.resolve),
  });

  const alice = await launch({ name: "alice", network });

  return { alice, answer: answer.promise };
};

describe("agents without onMessage", () => {
  it("refuse messages to them", async () => {
    const network = new MemoryRelay();
    const alice = await launch({ name: "alice", network });
    const bob = await launch({ name: "bob", network });

    const sending = bob.send("alice", "Hi");

    await expect(sending).rejects.toThrow(
      new MessagesNotAcceptedError("alice"),
    );
    await expect(sending).rejects.toThrow(refusal);

    await alice.close();
  });

  it("have a MemoryRelay refuse messages to them once they pass no questions up", async () => {
    const network = new MemoryRelay();
    const alice = await launch({
      name: "alice",
      network,
      forward: { questions: false },
    });
    const bob = await launch({ name: "bob", network });

    await expect(bob.send("alice", "Hi")).rejects.toThrow(
      new MessagesNotAcceptedError("alice"),
    );

    await alice.close();
  });

  it("refuse their executors' questions", async () => {
    const { alice, answer } = await askAlice((task) =>
      task.send("Formal or casual?"),
    );

    await alice.propose("writer", "Write a toast");

    await expect(answer).resolves.toEqual(
      new MessagesNotAcceptedError("alice"),
    );
  });

  it("let sendWithDefault() fall back", async () => {
    const { alice, answer } = await askAlice((task) =>
      task.sendWithDefault("Formal or casual?", 1000, "casual"),
    );

    await alice.propose("writer", "Write a toast");

    await expect(answer).resolves.toBe("casual");
  });

  it("refuse a delegated task's questions passed up the chain to them", async () => {
    const network = new MemoryRelay();
    const asked = Promise.withResolvers<unknown>();
    await launch({
      name: "translator",
      network,
      onTask: (task) =>
        task.send("Formal or casual?").then(asked.resolve, asked.resolve),
    });

    await launch({
      name: "planner",
      network,
      onMessage: () => "Ask alice",
      onTask: async (task, agent) => {
        await (await agent.propose("translator", task.text)).result();
      },
    });

    const alice = await launch({ name: "alice", network });

    await alice.propose("planner", "Translate this");

    await expect(asked.promise).resolves.toEqual(
      new MessagesNotAcceptedError("alice"),
    );
  });

  it("let a delegated task's sendWithDefault() fall back once its question is passed up the chain to them", async () => {
    const network = new MemoryRelay();
    await launch({
      name: "translator",
      network,
      onTask: async (task) => {
        const reply = await task.sendWithDefault(
          "Formal or casual?",
          1000,
          "casual",
        );

        return typeof reply === "string" ? reply : reply.text;
      },
    });

    await launch({
      name: "planner",
      network,
      onTask: async (task, agent) => {
        const [answer] = await (
          await agent.propose("translator", task.text)
        ).result();

        return answer?.type === "text" ? answer.text : "";
      },
    });

    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("planner", "Translate this");

    await expect(task.result()).resolves.toMatchObject([{ text: "casual" }]);
  });

  it("read an error reply whose failure a newer agent named as a failed message", async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });

    const sending = alice.send("bob", "Hi");
    await flush();
    await deliver({
      type: "error",
      id: "e",
      from: "bob",
      to: "alice",
      replyTo: sent[0]!.id,
      error: "Bob is away",
      failure: { code: "away", agent: "bob" } as never,
    });

    await expect(sending).rejects.toMatchObject(
      new MessageFailedError("bob", "Bob is away"),
    );
  });

  it("refuse steering, even for a task whose inbox is open", async () => {
    const network = new MemoryRelay();
    const opened = Promise.withResolvers<void>();
    await launch({
      name: "painter",
      network,
      onTask: async (task) => {
        task.openInbox();
        opened.resolve();
        await aborted(task.signal);
      },
    });

    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("painter", "Paint the logo");
    await opened.promise;

    await expect(task.send("Make it blue", { steer: true })).rejects.toThrow(
      new MessagesNotAcceptedError("painter"),
    );

    await task.cancel();
  });
});
