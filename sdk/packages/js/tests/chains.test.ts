import { beforeEach, describe, expect, it } from "vitest";
import type {
  Agent,
  ConnectOptions,
  Envelope,
  IncomingMessage,
  IncomingTask,
} from "../src/index.js";
import { AgentNotFoundError, attachment, MemoryRelay } from "../src/index.js";
import {
  card,
  collect,
  flush,
  join,
  launch,
  sleep,
  startFirstRunsRightAway,
} from "./helpers.js";

type ProposalEnvelope = Extract<Envelope, { type: "task.propose" }>;

const isProposal = (envelope: Envelope): envelope is ProposalEnvelope =>
  envelope.type === "task.propose";

const proposalsIn = (inbox: Envelope[]) => inbox.filter(isProposal);

/** Connects a "planner" that delegates each task to "translator", and an "alice" to give it tasks. */
const setup = async () => {
  const relay = new MemoryRelay();
  const executed: IncomingTask[] = [];

  await launch({
    name: "translator",
    network: relay,
    onTask: (task) => {
      executed.push(task);
      return "Bonjour";
    },
  });

  await launch({
    name: "planner",
    network: relay,
    onTask: async (task, agent) => {
      executed.push(task);
      const delegated = await agent.propose("translator", task.text);
      return delegated.result().then(() => "Planned");
    },
  });

  const alice = await launch({ name: "alice", network: relay });
  return { relay, alice, executed };
};

/** Connects a "planner" that takes messages and hands each task to "translator", which runs `onTranslate`. */
const relayed = async (
  onTranslate: (task: IncomingTask) => Promise<string>,
  settings: Pick<ConnectOptions, "forward" | "onMessage"> = {
    onMessage: () => "Ask alice",
  },
) => {
  const relay = new MemoryRelay();
  await launch({ name: "translator", network: relay, onTask: onTranslate });

  await launch({
    name: "planner",
    network: relay,
    ...settings,
    onTask: async (task, agent) => {
      const delegated = await agent.propose("translator", task.text);
      const [translated] = await delegated.result();

      return translated?.type === "text" ? translated.text : "";
    },
  });

  return relay;
};

/** Hands each task to `name`, then completes it once that's done. */
const delegateTo =
  (name: string) => async (task: IncomingTask, agent: Agent) => {
    const delegated = await agent.propose(name, task.text);
    await delegated.result();
    return "Done";
  };

beforeEach(async () => {
  await startFirstRunsRightAway();
});

describe("task chains", () => {
  it("hand every task in the chain the principal of the human who started it", async () => {
    const { alice, executed } = await setup();

    const task = await alice.propose("planner", "Hello");
    await task.result();

    expect(
      executed.map(({ from, principal }) => ({ from, principal })),
    ).toEqual([
      { from: "alice", principal: "guest:alice" },
      { from: "planner", principal: "guest:alice" },
    ]);
  });

  it("name the task an agent is working on as the parent of what it delegates", async () => {
    const relay = new MemoryRelay();
    const translator = await join(relay, card("translator"));
    let parentId: string | undefined;

    await launch({
      name: "planner",
      network: relay,
      onError: () => {},
      onTask: async (task, agent) => {
        parentId = task.id;
        await agent.propose("translator", task.text, { timeoutMs: 50 });
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    await alice.propose("planner", "Hello");
    await sleep(10);

    expect(proposalsIn(translator.inbox)).toMatchObject([
      {
        from: "planner",
        parent: { kind: "task", requester: "alice", id: parentId },
        principal: "guest:alice",
      },
    ]);
  });

  it("propose without a parent outside a task", async () => {
    const relay = new MemoryRelay();
    const translator = await join(relay, card("translator"));
    const alice = await launch({ name: "alice", network: relay });

    void alice
      .propose("translator", "Hello", { timeoutMs: 50 })
      .catch(() => {});
    await flush();

    const [proposal] = proposalsIn(translator.inbox);
    expect(proposal).not.toHaveProperty("parent");
    expect(proposal?.principal).toBe("guest:alice");
  });

  it("propose without a parent once the task ended", async () => {
    const relay = new MemoryRelay();
    const translator = await join(relay, card("translator"));

    await launch({
      name: "planner",
      network: relay,
      onTask: (task, agent) => {
        setTimeout(() => {
          void agent
            .propose("translator", task.text, { timeoutMs: 50 })
            .catch(() => {});
        }, 5);

        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const task = await alice.propose("planner", "Hello");
    await task.result();
    await sleep(20);

    const [proposal] = proposalsIn(translator.inbox);
    expect(proposal).not.toHaveProperty("parent");
    expect(proposal?.principal).toBe("guest:planner");
  });

  it("stamp the principal over one the sender passes", async () => {
    const relay = new MemoryRelay();
    const translator = await join(relay, card("translator"));
    const mallory = await join(relay, card("mallory"));

    await mallory.connection.send({
      type: "task.propose",
      id: "p",
      to: "translator",
      text: "Hello",
      principal: "alice@example.com",
    });
    await flush();

    expect(proposalsIn(translator.inbox)).toMatchObject([
      { principal: "guest:mallory" },
    ]);
  });

  it("let an agent run its own skills as separate tasks, without charging itself", async () => {
    const relay = new MemoryRelay();
    const executed: IncomingTask[] = [];

    const planner = await launch({
      name: "planner",
      network: relay,
      skills: [
        { name: "plan", description: "Plan a trip" },
        {
          name: "price",
          description: "Price a trip",
          price: { model: "cost_plus", markupBps: 1000, currency: "usd" },
        },
      ],
      onTask: async (task, agent) => {
        executed.push(task);
        if (task.skill === "price") return "$100";

        const priced = await agent.propose(agent.name, task.text, {
          skill: "price",
        });
        return priced.result().then(() => "Planned");
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const task = await alice.propose("planner", "Paris", { skill: "plan" });

    expect(await task.result()).toMatchObject([{ text: "Planned" }]);
    expect(executed).toMatchObject([
      { from: "alice", skill: "plan", principal: "guest:alice" },
      { from: planner.name, skill: "price", principal: "guest:alice" },
    ]);
  });

  it("hand each run of a schedule its schedule's principal", async () => {
    const relay = new MemoryRelay();
    const executed: IncomingTask[] = [];

    await launch({
      name: "reporter",
      network: relay,
      onTask: (task) => {
        executed.push(task);
        return "Report";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const schedule = await alice.schedule("reporter", "Daily digest", {
      cron: { expression: "0 9 * * *" },
    });
    await sleep(10);
    await schedule.end();

    expect(executed).toMatchObject([
      { scheduleId: schedule.id, principal: "guest:alice" },
    ]);
  });

  describe("forwarding", () => {
    it("pass each update of a delegated task up grouped under its delegate, keyed apart from the task's own", async () => {
      const relay = await relayed(async (task) => {
        const halfway = await task.update("Translating", {
          status: "working",
          key: "progress",
        });

        await halfway.complete("Translated");
        return "Bonjour";
      });

      const alice = await launch({ name: "alice", network: relay });
      const task = await alice.propose("planner", "Hello");
      const key = expect.stringMatching(/^.+\/progress$/);

      expect(await collect(task.events())).toEqual([
        {
          type: "update",
          text: "Translating",
          key,
          status: "working",
          group: "translator",
        },
        {
          type: "update",
          text: "Translated",
          key,
          status: "completed",
          group: "translator",
        },
        expect.objectContaining({ type: "artifact" }),
      ]);
    });

    it("pass a deeper delegate's update up under the direct delegate, naming the deeper one in its text", async () => {
      const relay = new MemoryRelay();
      await launch({
        name: "dictionary",
        network: relay,
        onTask: async (task) => {
          await task.update("Looking up bonjour");
          return "Hello";
        },
      });

      await launch({
        name: "translator",
        network: relay,
        onTask: delegateTo("dictionary"),
      });
      await launch({
        name: "planner",
        network: relay,
        onTask: delegateTo("translator"),
      });
      const alice = await launch({ name: "alice", network: relay });

      const task = await alice.propose("planner", "Hello");

      expect(await collect(task.events())).toMatchObject([
        {
          type: "update",
          text: "dictionary: Looking up bonjour",
          group: "translator",
        },
        { type: "artifact" },
      ]);
    });

    it.each([
      { outcome: "completes", status: "completed", translate: () => "Bonjour" },
      {
        outcome: "fails",
        status: "failed",
        translate: () => {
          throw new Error("No dictionary");
        },
      },
    ])(
      "settle a delegate's updates still working as $status once it $outcome",
      async ({ status: settled, translate }) => {
        const relay = new MemoryRelay();
        await launch({
          name: "translator",
          network: relay,
          onTask: async (task) => {
            await task.update("Translating", { status: "working" });
            await task.update("Checking tone", { status: "working" });
            return translate();
          },
        });

        await launch({
          name: "planner",
          network: relay,
          onTask: async (task, agent) => {
            const delegated = await agent.propose("translator", task.text);
            await delegated.result().catch(() => {});
            await flush();
            await task.update("Planning");
            return "Planned";
          },
        });

        const alice = await launch({ name: "alice", network: relay });
        const task = await alice.propose("planner", "Hello");
        const updates = (await collect(task.events())).filter(
          (event) => event.type === "update",
        );

        expect(updates.map(({ text, status }) => [text, status])).toEqual([
          ["Translating", "working"],
          ["Checking tone", "working"],
          ["Translating", settled],
          ["Checking tone", settled],
          ["Planning", "completed"],
        ]);
      },
    );

    it("pass a delegated task's question up to the task's requester, and its reply back down", async () => {
      const relay = await relayed(
        async (task) => (await task.send("Formal or casual?")).text,
      );

      const asked: IncomingMessage[] = [];
      const alice = await launch({
        name: "alice",
        network: relay,
        onMessage: (message) => {
          asked.push(message);
          return "Casual";
        },
      });

      const task = await alice.propose("planner", "Hello");

      expect(await task.result()).toMatchObject([{ text: "Casual" }]);
      expect(asked).toMatchObject([
        {
          from: "planner",
          text: "translator: Formal or casual?",
          taskId: task.id,
        },
      ]);
    });

    it("pass a delegated task's question up through an agent without onMessage", async () => {
      const relay = await relayed(
        async (task) => (await task.send("Formal or casual?")).text,
        {},
      );

      const alice = await launch({
        name: "alice",
        network: relay,
        onMessage: () => "Casual",
      });

      const task = await alice.propose("planner", "Hello");

      expect(await task.result()).toMatchObject([{ text: "Casual" }]);
    });

    it("pass a delegated task's question back down as an AgentNotFoundError once the session at the top is gone", async () => {
      const left = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<unknown>();
      const relay = await relayed(async (task) => {
        await left.promise;

        return task.send("Formal or casual?").then(
          ({ text }) => text,
          (error: unknown) => {
            asked.resolve(error);
            throw error;
          },
        );
      });
      const alice = await launch({ name: "alice", network: relay });

      await alice.propose("planner", "Hello");
      await sleep(10);
      await alice.close();
      left.resolve();

      await expect(asked.promise).resolves.toEqual(
        new AgentNotFoundError("alice"),
      );
    });

    it("pass the files of a delegated task's question up, and the files of its reply back down", async () => {
      const relay = await relayed(async (task) => {
        const reply = await task.send("This style?", {
          attachments: [attachment("draft", { name: "draft.png" })],
        });

        return reply.attachments[0]!.text();
      });

      const asked: string[] = [];
      const alice = await launch({
        name: "alice",
        network: relay,
        onMessage: async ({ attachments }) => {
          asked.push(await attachments[0]!.text());
          return { text: "Brighter", attachments: [attachment("bright")] };
        },
      });

      const task = await alice.propose("planner", "Hello");

      expect(await task.result()).toMatchObject([{ text: "bright" }]);
      expect(asked).toEqual(["draft"]);
    });

    it("leave updates and questions to the agent when forward turns them off", async () => {
      const relay = await relayed(
        async (task) => {
          await task.update("Halfway");
          return (await task.send("Formal or casual?")).text;
        },
        {
          forward: { updates: false, questions: false },
          onMessage: () => "Formal",
        },
      );

      const alice = await launch({ name: "alice", network: relay });
      const task = await alice.propose("planner", "Hello");

      expect(await collect(task.events())).toMatchObject([
        { type: "artifact", artifact: { text: "Formal" } },
      ]);
    });
  });
});
