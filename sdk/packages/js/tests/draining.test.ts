import { describe, expect, it, vi } from "vitest";
import type { ConnectOptions, Relay, Skill } from "../src/index.js";
import { create, MemoryRelay } from "../src/index.js";
import { launch, manualRelay, sleep } from "./helpers.js";

type TaskHandler = NonNullable<ConnectOptions["onTask"]>;

const translate: Skill = {
  name: "translate",
  description: "Translates a text",
  resumable: true,
};

const textOf = async (task: { result: () => Promise<unknown[]> }) => {
  const [artifact] = (await task.result()) as { text?: string }[];
  return artifact?.text;
};

/** Connects another session of "bob", creating the agent if it doesn't exist yet. */
const connectBob = async (network: Relay, onTask: TaskHandler) => {
  const handle = await create({
    name: "bob",
    description: "Bob",
    skills: [translate],
    network,
    upsert: true,
  });

  return handle.connect({ onTask });
};

/** Has "alice" propose a task to "bob", whose session holds it until the returned `finish` is called. */
const startOnBob = async () => {
  const network = new MemoryRelay();
  const finished = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const bob = await connectBob(network, () => {
    started.resolve();
    return finished.promise;
  });

  const alice = await launch({ name: "alice", network });
  const task = await alice.propose("bob", "Translate this", {
    skill: "translate",
  });

  await started.promise;
  return { network, bob, alice, task, finish: finished.resolve };
};

describe("draining on a MemoryRelay", () => {
  it("waits for the tasks a draining session runs, which still reach their requester", async () => {
    const { bob, task, finish } = await startOnBob();
    const drained = vi.fn<() => void>();

    const draining = bob.drain({ deadlineMs: 60_000 }).then(drained);
    await sleep(10);

    expect(drained).not.toHaveBeenCalled();

    finish("Bonjour");
    await draining;

    expect(await textOf(task)).toBe("Bonjour");
  });

  it("still delivers a draining session what the tasks it delegated send", async () => {
    const { alice, task, finish } = await startOnBob();

    await alice.drain({ deadlineMs: 0 });
    finish("Bonjour");

    expect(await textOf(task)).toBe("Bonjour");
  });
});

describe("drain", () => {
  it("asks the relay to drain the session", async () => {
    const { relay, sent } = manualRelay();
    const bob = await launch({ name: "bob", network: relay });

    await bob.drain({ deadlineMs: 0 });

    expect(sent).toEqual([{ type: "session.drain", id: expect.any(String) }]);
  });
});
