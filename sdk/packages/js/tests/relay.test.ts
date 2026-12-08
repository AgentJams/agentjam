import { describe, expect, it } from "vitest";
import {
  AgentJamError,
  AgentNotFoundError,
  MemoryRelay,
} from "../src/index.js";
import { card, flush, join, launch } from "./helpers.js";

const messageTo = (to: string, id: string, text = id) => ({
  type: "message" as const,
  id,
  to,
  conversationId: "c",
  text,
});

const proposalTo = (to: string, id: string) => ({
  type: "task.propose" as const,
  id,
  to,
  text: id,
});

const messageAbout = (to: string, id: string, taskId: string) => ({
  ...messageTo(to, id),
  taskId,
});

const cancelOf = (to: string, taskId: string) => ({
  type: "task.cancel" as const,
  id: crypto.randomUUID(),
  to,
  taskId,
});

type Joined = Awaited<ReturnType<typeof join>>;

/** Splits two sessions into the one that received envelope `id` and the other. */
const findHolder = (sessions: Joined[], id: string) => {
  const holder = sessions.find(({ inbox }) =>
    inbox.some((envelope) => envelope.id === id),
  );

  const other = sessions.find((session) => session !== holder);
  return [holder!, other!] as const;
};

/** Connects "alice" and two sessions of "bob". */
const joinSessions = async () => {
  const relay = new MemoryRelay();
  const alice = await join(relay, card("alice"));
  const sessions = [
    await join(relay, card("bob")),
    await join(relay, card("bob")),
  ];

  return { relay, alice, sessions };
};

describe("MemoryRelay", () => {
  it("delivers envelopes stamped with the sender's name", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const bob = await join(relay, card("bob"));

    await alice.connection.send(messageTo("bob", "1", "hi"));
    await flush();

    expect(bob.inbox).toEqual([
      {
        type: "message",
        id: "1",
        from: "alice",
        to: "bob",
        conversationId: "c",
        text: "hi",
        history: [],
      },
    ]);
  });

  it("round-trips envelopes through JSON so recipients never share references", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const bob = await join(relay, card("bob"));
    const envelope = messageTo("bob", "1", "a");

    await alice.connection.send(envelope);
    envelope.text = "mutated";
    await flush();

    expect(bob.inbox[0]).toMatchObject({ text: "a" });
  });

  it("preserves per-sender ordering", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const bob = await join(relay, card("bob"));

    for (const id of ["1", "2", "3"]) {
      await alice.connection.send(messageTo("bob", id));
    }

    await flush();

    expect(bob.inbox.map((envelope) => envelope.id)).toEqual(["1", "2", "3"]);
  });

  it("rejects envelopes addressed to unknown agents", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));

    await expect(
      alice.connection.send({
        type: "task.complete",
        id: "1",
        to: "ghost",
        taskId: "t",
      }),
    ).rejects.toBeInstanceOf(AgentNotFoundError);
  });

  it("connects many sessions of one agent, but only one per instance", async () => {
    const relay = new MemoryRelay();
    const connect = () =>
      relay.connect("alice", async () => {}, {}, { instanceId: "worker-1" });

    await join(relay, card("alice"));
    await join(relay, card("alice"));
    await connect();

    await expect(connect()).rejects.toThrow(
      new AgentJamError('Instance "worker-1" of "alice" is already connected'),
    );
  });

  it("unregisters the agent and frees its name once its connection closes", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const bob = await join(relay, card("bob"));

    await bob.connection.close();

    await expect(
      alice.connection.send({
        type: "task.complete",
        id: "1",
        to: "bob",
        taskId: "t",
      }),
    ).rejects.toBeInstanceOf(AgentNotFoundError);

    await expect(join(relay, card("bob"))).resolves.toBeDefined();
  });

  it("stops a closed connection from sending or evicting a newer agent with the same name", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const stale = await join(relay, card("bob"));

    await stale.connection.close();
    const bob = await join(relay, card("bob"));
    await stale.connection.close();

    await expect(
      stale.connection.send(messageTo("alice", "1")),
    ).rejects.toThrow("closed");

    await alice.connection.send(messageTo("bob", "2"));
    await flush();
    expect(bob.inbox).toHaveLength(1);
  });

  it("attaches each conversation's answered turns to its messages", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const bob = await join(relay, card("bob"));
    const message = { type: "message" as const, conversationId: "c" };

    await alice.connection.send({ ...message, id: "m1", to: "bob", text: "1" });
    await bob.connection.send({
      type: "reply",
      id: "r1",
      to: "alice",
      replyTo: "m1",
      text: "2",
    });

    await bob.connection.send({ ...message, id: "m2", to: "alice", text: "3" });
    await alice.connection.send({
      ...message,
      id: "m3",
      to: "bob",
      text: "4",
      conversationId: "other",
    });

    await flush();

    expect(alice.inbox.at(-1)).toMatchObject({
      id: "m2",
      history: [
        { id: "m1", from: "alice", to: "bob", conversationId: "c", text: "1" },
        { id: "r1", from: "bob", to: "alice", conversationId: "c", text: "2" },
      ],
    });

    expect(bob.inbox.at(-1)).toMatchObject({ id: "m3", history: [] });
  });

  it("records a turn once, and only after it's answered", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const bob = await join(relay, card("bob"));
    const message = {
      type: "message" as const,
      to: "bob",
      conversationId: "c",
    };

    const reply = { type: "reply" as const, to: "alice", text: "pong" };

    await alice.connection.send({ ...message, id: "failed", text: "x" });
    await bob.connection.send({
      type: "error",
      id: "e",
      to: "alice",
      replyTo: "failed",
      error: "boom",
    });

    await alice.connection.send({ ...message, id: "m", text: "ping" });
    await bob.connection.send({ ...reply, id: "r", replyTo: "m" });
    await alice.connection.send({ ...message, id: "m", text: "ping" });
    await bob.connection.send({ ...reply, id: "r", replyTo: "m" });
    await alice.connection.send({ ...message, id: "next", text: "again" });
    await flush();

    expect(bob.inbox.at(-1)).toMatchObject({
      id: "next",
      history: [{ id: "m" }, { id: "r" }],
    });
  });

  it("lets a message's recipient answer it again once it's answered", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const bob = await join(relay, card("bob"));
    const reply = { type: "reply" as const, to: "alice", replyTo: "m" };

    await alice.connection.send(messageTo("bob", "m", "hi"));
    await bob.connection.send({ ...reply, id: "r", text: "pong" });
    await bob.connection.send({ ...reply, id: "r", text: "pong" });
    await flush();

    expect(alice.inbox.map((envelope) => envelope.id)).toEqual(["r", "r"]);
  });

  it("tells the sessions a departed session worked with what it abandoned", async () => {
    const relay = new MemoryRelay();
    const alice = await join(relay, card("alice"));
    const carol = await join(relay, card("carol"));
    const bob = await join(relay, card("bob"));

    await alice.connection.send(proposalTo("bob", "t"));
    await alice.connection.send(messageTo("bob", "m"));
    await bob.connection.close();
    await bob.connection.close();
    await flush();

    expect(alice.inbox).toEqual([
      {
        type: "disconnect",
        id: expect.any(String),
        from: "bob",
        to: "alice",
        abandoned: ["t", "m"],
      },
    ]);

    expect(carol.inbox).toEqual([]);
  });

  it("finds agents by skill and by free-text query", async () => {
    const relay = new MemoryRelay();
    const translate = {
      name: "translate",
      description: "Translate text into French",
    };

    const alice = await join(relay, card("alice"));
    await join(relay, card("translator", [translate]));
    await join(
      relay,
      card("calculator", [{ name: "math", description: "Evaluate sums" }]),
    );

    expect(await alice.connection.find({ skill: "translate" })).toEqual([
      card("translator", [translate]),
    ]);

    expect(
      (await alice.connection.find({ query: "FRENCH" })).map(
        (agent) => agent.name,
      ),
    ).toEqual(["translator"]);

    expect(await alice.connection.find({})).toHaveLength(3);
  });

  it("runs tasks on priced skills for free", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "painter",
      network: relay,
      skills: [
        {
          name: "paint",
          description: "Paints a picture",
          price: { model: "flat", amountCents: 500, currency: "usd" },
        },
      ],
      onTask: () => "A painting",
    });
    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("painter", "Paint a cat", {
      skill: "paint",
    });

    expect(await task.result()).toMatchObject([
      { type: "text", text: "A painting" },
    ]);
  });

  it("delivers a preparation without the input, run mode and attachments its skill's work needs", async () => {
    const relay = new MemoryRelay();
    const triage = {
      name: "triage",
      description: "Triages email",
      runsAs: ["trigger" as const],
      triggers: [{ name: "email", description: "A new email", config: {} }],
      inputSchema: {
        type: "object",
        properties: { folder: { type: "string" } },
        required: ["folder"],
      },
      attachments: {
        mustInclude: {
          rules: { description: "Rules", anyOf: [{ extension: ".txt" }] },
        },
      },
    };
    const inbox = await join(relay, card("inbox", [triage]));
    const alice = await join(relay, card("alice"));

    await alice.connection.send({
      ...proposalTo("inbox", "p"),
      skill: "triage",
      prepare: true,
    });

    expect(inbox.inbox).toMatchObject([{ id: "p", prepare: true }]);
  });

  it("refuses a preparation of a skill the agent doesn't have", async () => {
    const relay = new MemoryRelay();
    await join(relay, card("inbox"));
    const alice = await join(relay, card("alice"));

    await alice.connection.send({
      ...proposalTo("inbox", "p"),
      skill: "triage",
      prepare: true,
    });

    expect(alice.inbox).toMatchObject([
      {
        type: "task.reject",
        replyTo: "p",
        reason: '"inbox" has no "triage" skill',
      },
    ]);
  });

  it("refuses a schedule with a follow-up", async () => {
    const relay = new MemoryRelay();
    await join(relay, card("reporter"));
    const alice = await join(relay, card("alice"));
    const then = {
      when: { condition: "Any bugs?" },
      to: "carol",
      skill: "fix",
    };

    await expect(
      alice.connection.send({
        ...proposalTo("reporter", "digest"),
        cron: { expression: "0 9 * * *" },
        then,
      }),
    ).rejects.toThrow(
      "MemoryRelay doesn't run schedule follow-ups, so propose the schedule without then",
    );
  });

  it("leaves out reviews, so agents report them as unsupported", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });
    const unsupported = new AgentJamError("This relay doesn't support reviews");

    await expect(alice.rate("t", 5)).rejects.toThrow(unsupported);
    await expect(alice.reviews("bob")).rejects.toThrow(unsupported);
  });

  it("leaves out disputes, so agents report them as unsupported", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });

    await expect(
      alice.dispute("t", "The chart plots the wrong quarter."),
    ).rejects.toThrow(new AgentJamError("This relay doesn't support disputes"));
  });
});

describe("MemoryRelay sessions", () => {
  it("sends every follow-up to the session bound to its task", async () => {
    const { alice, sessions } = await joinSessions();

    await alice.connection.send(proposalTo("bob", "t"));
    await flush();
    const [holder, other] = findHolder(sessions, "t");
    for (const reason of ["a", "b", "c"]) {
      await alice.connection.send({ ...cancelOf("bob", "t"), reason });
    }

    await flush();

    expect(holder.inbox.map(({ type }) => type)).toEqual([
      "task.propose",
      "task.cancel",
      "task.cancel",
      "task.cancel",
    ]);

    expect(other.inbox).toEqual([]);
  });

  it("refuses a follow-up once the session bound to its task is gone", async () => {
    const { alice, sessions } = await joinSessions();

    await alice.connection.send(proposalTo("bob", "t"));
    await flush();
    const [holder] = findHolder(sessions, "t");
    await holder.connection.close();

    await expect(
      alice.connection.send(cancelOf("bob", "t")),
    ).rejects.toBeInstanceOf(AgentNotFoundError);
  });

  it("keeps a conversation with the session that answered it", async () => {
    const { alice, sessions } = await joinSessions();

    await alice.connection.send(messageTo("bob", "m1"));
    await flush();
    const [holder, other] = findHolder(sessions, "m1");
    await holder.connection.send({
      type: "reply",
      id: "r1",
      to: "alice",
      replyTo: "m1",
      text: "pong",
    });

    for (const id of ["m2", "m3", "m4", "m5"]) {
      await alice.connection.send(messageTo("bob", id));
    }

    await flush();

    expect(holder.inbox.map(({ id }) => id)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
      "m5",
    ]);

    expect(other.inbox).toEqual([]);
  });

  it("sends a message about a task to the session on its other side, and only from a party to it", async () => {
    const { relay, alice, sessions } = await joinSessions();
    const carol = await join(relay, card("carol"));

    await alice.connection.send(proposalTo("bob", "t"));
    await flush();
    const [holder, other] = findHolder(sessions, "t");
    for (const id of ["m1", "m2", "m3"]) {
      await alice.connection.send(messageAbout("bob", id, "t"));
    }

    await holder.connection.send(messageAbout("alice", "m4", "t"));
    await flush();

    expect(holder.inbox.map(({ id }) => id)).toEqual(["t", "m1", "m2", "m3"]);
    expect(alice.inbox).toMatchObject([{ id: "m4", taskId: "t" }]);

    await expect(
      other.connection.send(messageAbout("alice", "m5", "t")),
    ).rejects.toThrow(
      'This session of "bob" isn\'t a party to task "t" with "alice"',
    );

    await expect(
      carol.connection.send(messageAbout("bob", "m6", "t")),
    ).rejects.toThrow(AgentJamError);
  });

  it("sends a message about an ended task from any session of a party to a live session on its other side", async () => {
    const { alice, sessions } = await joinSessions();

    await alice.connection.send(proposalTo("bob", "t"));
    await flush();
    const [holder, other] = findHolder(sessions, "t");
    await holder.connection.send({
      type: "task.complete",
      id: "done",
      to: "alice",
      taskId: "t",
    });
    await holder.connection.close();

    await other.connection.send(messageAbout("alice", "m1", "t"));
    await alice.connection.send(messageAbout("bob", "m2", "t"));
    await flush();

    expect(alice.inbox.at(-1)).toMatchObject({ id: "m1", taskId: "t" });
    expect(other.inbox).toMatchObject([{ id: "m2", taskId: "t" }]);
  });
});
