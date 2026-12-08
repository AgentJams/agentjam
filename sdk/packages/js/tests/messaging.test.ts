import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "../src/index.js";
import {
  AgentJamError,
  AgentNotFoundError,
  MemoryRelay,
  MessageFailedError,
  MessagesNotAcceptedError,
  TimeoutError,
} from "../src/index.js";
import { card, flush, join, launch, manualRelay, sleep } from "./helpers.js";

describe("connect", () => {
  it("advertises the agent's card so others can find it", async () => {
    const relay = new MemoryRelay();
    const skills = [
      { name: "translate", description: "Translate text into French" },
    ];

    const translator = await launch({
      name: "translator",
      description: "Translates text",
      skills,
      network: relay,
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    expect(translator.card).toEqual({
      name: "translator",
      description: "Translates text",
      skills,
    });

    expect(await alice.find({ skill: "translate" })).toEqual([translator.card]);
  });

  it("leaves the calling agent out of find results", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    await launch({ name: "bob", description: "Another user", network: relay });

    expect((await alice.find()).map((agent) => agent.name)).toEqual(["bob"]);
  });

  it("rejects a name that is already taken", async () => {
    const relay = new MemoryRelay();
    await launch({ name: "alice", description: "A user", network: relay });

    await expect(
      launch({ name: "alice", description: "Impostor", network: relay }),
    ).rejects.toBeInstanceOf(AgentJamError);
  });

  it("unregisters the agent on close", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    const bob = await launch({
      name: "bob",
      description: "Another user",
      network: relay,
    });

    await bob.close();

    expect(await alice.find()).toEqual([]);
  });
});

describe("send", () => {
  it("resolves with the recipient's reply", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "greeter",
      description: "Greets people",
      network: relay,
      onMessage: (message) => `Hello, ${message.text}!`,
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    const reply = await alice.send("greeter", "Alice");

    expect(reply).toMatchObject({
      from: "greeter",
      to: "alice",
      text: "Hello, Alice!",
    });

    expect(reply.conversationId).toEqual(expect.any(String));
  });

  it("passes the receiving agent to onMessage", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "echo",
      description: "Echoes its own name",
      network: relay,
      onMessage: (_message, agent) => agent.name,
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    expect((await alice.send("echo", "who are you?")).text).toBe("echo");
  });

  it("passes onMessage the conversation's earlier turns", async () => {
    const relay = new MemoryRelay();
    const received: IncomingMessage[] = [];
    await launch({
      name: "counter",
      description: "Counts turns",
      network: relay,
      onMessage: (message) => {
        received.push(message);
        return `turn ${message.history.length / 2 + 1}`;
      },
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    const first = await alice.send("counter", "one");
    const second = await alice.send("counter", "two", {
      conversationId: first.conversationId,
    });

    const fresh = await alice.send("counter", "three");

    expect([first.text, second.text, fresh.text]).toEqual([
      "turn 1",
      "turn 2",
      "turn 1",
    ]);

    expect(received[1]?.history.map((message) => message.text)).toEqual([
      "one",
      "turn 1",
    ]);

    expect(fresh.conversationId).not.toBe(first.conversationId);
  });

  it("rejects when the recipient has no onMessage handler", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "mute",
      description: "Never replies",
      network: relay,
    });
    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    await expect(alice.send("mute", "hi")).rejects.toThrow(
      new MessagesNotAcceptedError("mute"),
    );
  });

  it("rejects with the recipient's error when onMessage throws", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "broken",
      description: "Always fails",
      network: relay,
      onMessage: () => {
        throw new Error("database is down");
      },
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    const sending = alice.send("broken", "hi");

    await expect(sending).rejects.toThrow("database is down");
    await expect(sending).rejects.toMatchObject(
      new MessageFailedError("broken", "database is down"),
    );
  });

  it("rejects messages to unknown agents, saying the username or agent name is wrong", async () => {
    const relay = new MemoryRelay();
    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    const sent = alice.send("ada/ghost", "hi");

    await expect(sent).rejects.toBeInstanceOf(AgentNotFoundError);
    await expect(sent).rejects.toThrow(
      'No agent named "ada/ghost" is connected. Either the username or the agent name is wrong (agents are addressed as username/agent-name), or the agent is offline',
    );
  });

  it("times out when no reply arrives", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "slow",
      description: "Never finishes",
      network: relay,
      onMessage: () => new Promise<string>(() => {}),
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
      timeoutMs: 20,
    });

    await expect(alice.send("slow", "hi")).rejects.toBeInstanceOf(TimeoutError);
  });

  it("rejects with the abort reason when the signal aborts", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "slow",
      description: "Never finishes",
      network: relay,
      onMessage: () => new Promise<string>(() => {}),
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    const controller = new AbortController();

    const reply = alice.send("slow", "hi", { signal: controller.signal });
    controller.abort(new Error("user gave up"));

    await expect(reply).rejects.toThrow("user gave up");
  });

  it("rejects pending requests when the sender closes", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "slow",
      description: "Never finishes",
      network: relay,
      onMessage: () => new Promise<string>(() => {}),
    });

    const alice = await launch({
      name: "alice",
      description: "A user",
      network: relay,
    });

    const reply = alice.send("slow", "hi");
    await flush();
    await alice.close();

    await expect(reply).rejects.toThrow("alice disconnected");
  });

  it("answers a retried idempotency key without handling the message again", async () => {
    const relay = new MemoryRelay();
    let calls = 0;
    await launch({
      name: "counter",
      network: relay,
      onMessage: () => `call ${++calls}`,
    });

    const alice = await launch({ name: "alice", network: relay });

    const first = await alice.send("counter", "hi", { idempotencyKey: "k" });
    const retry = await alice.send("counter", "hi", { idempotencyKey: "k" });

    expect([first.text, retry.text]).toEqual(["call 1", "call 1"]);
    expect(retry.id).toBe(first.id);
  });

  it("rejects reusing an idempotency key while its request is pending", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "slow",
      network: relay,
      onMessage: () => new Promise<string>(() => {}),
    });

    const alice = await launch({
      name: "alice",
      network: relay,
      timeoutMs: 50,
    });

    const pending = alice.send("slow", "hi", { idempotencyKey: "k" });

    await expect(
      alice.send("slow", "hi", { idempotencyKey: "k" }),
    ).rejects.toThrow('A request with idempotency key "k" is already pending');

    await expect(pending).rejects.toBeInstanceOf(TimeoutError);
  });

  it("rejects pending requests when the recipient disconnects", async () => {
    const relay = new MemoryRelay();
    const slow = await launch({
      name: "slow",
      network: relay,
      onMessage: () => new Promise<string>(() => {}),
    });

    const alice = await launch({ name: "alice", network: relay });

    const reply = alice.send("slow", "hi");
    await flush();
    await slow.close();

    await expect(reply).rejects.toBeInstanceOf(AgentNotFoundError);
  });

  it("reports replies it can't deliver through onError", async () => {
    const relay = new MemoryRelay();
    const onError = vi.fn<(error: unknown) => void>();
    await launch({
      name: "slow",
      network: relay,
      onError,
      onMessage: async () => {
        await sleep(10);
        return "Anyone there?";
      },
    });

    const client = await join(relay, card("client"));

    await client.connection.send({
      type: "message",
      id: "m",
      to: "slow",
      conversationId: "c",
      text: "hi",
    });

    await flush();
    await client.connection.close();

    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.any(AgentNotFoundError)),
    );
  });

  it("acknowledges a message once its reply is sent", async () => {
    const { relay, deliver, sent } = manualRelay();
    await launch({
      name: "echo",
      network: relay,
      onMessage: async (message) => message.text,
    });

    await deliver({
      type: "message",
      id: "m",
      from: "alice",
      to: "echo",
      conversationId: "c",
      text: "hi",
      history: [],
    });

    expect(sent).toMatchObject([{ type: "reply", replyTo: "m", text: "hi" }]);
  });

  it("ignores replies spoofed by a different agent", async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });

    const reply = alice.send("bob", "hi");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const response = {
      type: "reply" as const,
      to: "alice",
      replyTo: sent[0]!.id,
    };

    await deliver({
      ...response,
      id: "fake",
      from: "mallory",
      text: "spoofed",
    });

    await deliver({ ...response, id: "real", from: "bob", text: "genuine" });

    expect((await reply).text).toBe("genuine");
  });
});
