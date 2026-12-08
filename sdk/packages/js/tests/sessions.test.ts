import { describe, expect, it, vi } from "vitest";
import type { IncomingTask } from "../src/index.js";
import { AgentJamError, TaskFailedError } from "../src/index.js";
import { launch, manualRelay } from "./helpers.js";

const forever = () => new Promise<string>(() => {});

/** Connects "alice" with a task she delegated to "bob", a task "carol" gave her, and a message awaiting bob's reply. */
const busyAlice = async () => {
  const manual = manualRelay();
  const onError = vi.fn<(error: unknown) => void>();
  const started = Promise.withResolvers<IncomingTask>();
  const alice = await launch({
    name: "alice",
    network: manual.relay,
    onError,
    onTask: (task) => {
      started.resolve(task);
      return forever();
    },
  });

  const proposal = alice.propose("bob", "Report");
  await vi.waitFor(() => expect(manual.sent).toHaveLength(1));
  void manual.deliver({
    type: "task.accept",
    id: crypto.randomUUID(),
    from: "bob",
    to: "alice",
    replyTo: manual.sent[0]!.id,
  });

  const outgoing = await proposal;
  void manual.deliver({
    type: "task.propose",
    id: "carol-task",
    from: "carol",
    to: "alice",
    text: "Translate",
  });

  const incoming = await started.promise;
  const reply = alice.send("bob", "Still there?");

  await vi.waitFor(() =>
    expect(manual.sent.at(-1)).toMatchObject({ type: "message" }),
  );

  return { ...manual, onError, outgoing, incoming, reply };
};

describe("session loss", () => {
  it("fails the work it ran but reattaches the tasks it delegated when the relay replaces the session", async () => {
    const {
      replaceSession,
      deliver,
      sent,
      onError,
      outgoing,
      incoming,
      reply,
    } = await busyAlice();
    const before = sent.length;

    replaceSession();

    await expect(reply).rejects.toThrow(/session/);
    expect(incoming.signal.aborted).toBe(true);
    expect(onError).toHaveBeenCalledWith(expect.any(AgentJamError));

    await vi.waitFor(() =>
      expect(sent.slice(before)).toEqual([
        {
          type: "task.reattach",
          id: expect.any(String),
          to: "bob",
          taskId: outgoing.id,
        },
      ]),
    );

    await deliver({
      type: "task.complete",
      id: crypto.randomUUID(),
      from: "bob",
      to: "alice",
      taskId: outgoing.id,
    });

    await expect(outgoing.result()).resolves.toEqual([]);
  });

  it("stops following the tasks it delegated once its connection fails for good", async () => {
    const { loseConnection, onError, outgoing, incoming, reply } =
      await busyAlice();

    const error = new AgentJamError("Another connection took over");

    loseConnection(error);

    await expect(reply).rejects.toThrow(error);
    await expect(outgoing.result()).rejects.toThrow(
      /took over\. The task keeps running/,
    );
    expect(incoming.signal.aborted).toBe(true);
    expect(onError).toHaveBeenCalledWith(error);
  });
});

const disconnect = (from: string, abandoned?: string[]) => ({
  type: "disconnect" as const,
  id: crypto.randomUUID(),
  from,
  to: "alice",
  ...(abandoned && { abandoned }),
});

describe("peer session loss", () => {
  it("fails only the work a departed session abandoned", async () => {
    const { deliver, sent, outgoing, reply } = await busyAlice();
    const settled = vi.fn<() => void>();
    void reply.then(settled, settled);

    await deliver(disconnect("bob", [outgoing.id]));

    await expect(outgoing.result()).rejects.toThrow(
      new TaskFailedError("bob disconnected"),
    );

    expect(settled).not.toHaveBeenCalled();

    const message = sent.findLast((draft) => draft.type === "message");
    await deliver(disconnect("bob", [message!.id]));

    await expect(reply).rejects.toThrow('No agent named "bob" is connected');
  });

  it("keeps a task its requester's other sessions still hold", async () => {
    const { deliver, incoming } = await busyAlice();

    await deliver(disconnect("carol", []));

    expect(incoming.signal.aborted).toBe(false);

    await deliver(disconnect("carol", ["carol-task"]));

    expect(incoming.signal.aborted).toBe(true);
  });

  it("abandons all work with a peer whose disconnect has no list", async () => {
    const { deliver, outgoing, reply } = await busyAlice();

    await deliver(disconnect("bob"));

    await expect(reply).rejects.toThrow('No agent named "bob" is connected');
    await expect(outgoing.result()).rejects.toThrow(TaskFailedError);
  });
});
