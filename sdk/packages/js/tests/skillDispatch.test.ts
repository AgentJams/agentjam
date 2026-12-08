import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import type {
  Agent,
  IncomingTask,
  SkillContext,
  TaskEnding,
  Verdict,
} from "../src/index.js";
import {
  accept,
  connect,
  create,
  defineSkill,
  InvalidInputError,
  MemoryRelay,
  reject,
  SkillRequiredError,
  skillsWith,
  TaskFailedError,
} from "../src/index.js";
import { launch, type LaunchOptions } from "./helpers.js";

type Store = { prefix: string };

const defineStoreSkill = skillsWith<Store>();

const greet = defineStoreSkill({
  name: "greet",
  description: "Greets someone by name. Keeps it short.",
  input: z.object({ name: z.string() }),
  perform: (task, { prefix }) => `${prefix} ${task.input.name}`,
});

const shout = defineSkill({
  name: "shout",
  description: "Shouts text",
  perform: (task) => task.text.toUpperCase(),
});

/** Launches a "greeter" with `options` on a fresh relay, along with an "alice" agent to propose to it. */
const serveGreeter = async (options: Partial<LaunchOptions<Store>> = {}) => {
  const network = new MemoryRelay();
  const greeter = await launch({
    name: "greeter",
    network,
    skills: [greet, shout],
    context: { prefix: "Hello" },
    ...options,
  });
  const alice = await launch({ name: "alice", network });

  return { greeter, alice };
};

const connectGreeter = () => [
  // @ts-expect-error The agent passes no context with a `prefix`.
  connect({ name: "greeter", skills: [greet] }),
  connect({ name: "greeter", skills: [greet], context: { prefix: "Hi" } }),
];

const proposeGreeting = (alice: Agent) =>
  alice.propose("greeter", "Greet Bob", {
    skill: "greet",
    input: { name: "Bob" },
  });

describe("skill dispatch", () => {
  it("runs each task with its skill's perform, passing the agent and the connect context", async () => {
    const contexts: SkillContext<Store>[] = [];
    const tracked = defineStoreSkill({
      ...greet,
      perform: (task, context) => {
        contexts.push(context);
        return `${context.prefix} ${task.input.name}`;
      },
    });
    const { greeter, alice } = await serveGreeter({ skills: [tracked] });

    const task = await proposeGreeting(alice);

    await expect(task.result()).resolves.toMatchObject([{ text: "Hello Bob" }]);
    expect(contexts).toEqual([{ prefix: "Hello", agent: greeter }]);
  });

  it("runs each skill's tasks with its own perform", async () => {
    const { alice } = await serveGreeter();

    const task = await alice.propose("greeter", "Hi there", {
      skill: "shout",
    });

    await expect(task.result()).resolves.toMatchObject([{ text: "HI THERE" }]);
  });

  it("hands onTask the tasks that name no skill or a skill without perform", async () => {
    const network = new MemoryRelay();
    const onTask = vi.fn<(task: IncomingTask) => string>(
      (task) => `onTask ran ${task.skill}`,
    );
    await launch({
      name: "greeter",
      network,
      skills: [{ name: "wave", description: "Waves" }, shout],
      onTask,
    });
    const alice = await launch({ name: "alice", network });

    const skilled = await alice.propose("greeter", "Wave", { skill: "wave" });
    const unskilled = await alice.propose("greeter", "Anything");

    await expect(skilled.result()).resolves.toMatchObject([
      { text: "onTask ran wave" },
    ]);
    await expect(unskilled.result()).resolves.toMatchObject([
      { text: "onTask ran undefined" },
    ]);
    expect(onTask).toHaveBeenCalledTimes(2);
  });

  it("rejects a proposal that names no skill without onTask, listing the skills", async () => {
    const { alice } = await serveGreeter();

    await expect(alice.propose("greeter", "Do anything")).rejects.toThrow(
      `"greeter" charges for its skills, so propose again with skill set to one of: "greet" (Greets someone by name.), "shout" (Shouts text)`,
    );
  });

  it("rejects a skill this process has no perform for without onTask", async () => {
    const network = new MemoryRelay();
    await create({
      name: "greeter",
      network,
      skills: [{ name: "wave", description: "Waves" }, shout],
    });
    await connect({ name: "greeter", network, skills: [shout] });
    const alice = await launch({ name: "alice", network });

    await expect(
      alice.propose("greeter", "Wave", { skill: "wave" }),
    ).rejects.toThrow(`"greeter" does not run the "wave" skill`);
  });

  it("asks the skill's consider once the onProposal gate accepted, with the connect context", async () => {
    const calls: string[] = [];
    const considered = defineStoreSkill({
      ...greet,
      consider: (proposal, { prefix, agent }) => {
        calls.push(`consider ${proposal.skill} ${prefix} ${agent.name}`);
        return reject("Not today");
      },
    });
    const { alice } = await serveGreeter({
      skills: [considered],
      onProposal: () => {
        calls.push("onProposal");
        return accept();
      },
    });

    await expect(proposeGreeting(alice)).rejects.toThrow("Not today");
    expect(calls).toEqual(["onProposal", "consider greet Hello greeter"]);
  });

  it("passes a proposal on to consider when the onProposal gate returns nothing, with the context", async () => {
    const calls: string[] = [];
    const considered = defineStoreSkill({
      ...greet,
      consider: () => {
        calls.push("consider");
        return accept();
      },
    });
    const { alice } = await serveGreeter({
      skills: [considered],
      onProposal: (_proposal, { prefix, agent }) => {
        calls.push(`onProposal ${prefix} ${agent.name}`);
        return undefined;
      },
    });

    await (await proposeGreeting(alice)).result();

    expect(calls).toEqual(["onProposal Hello greeter", "consider"]);
  });

  it("lets the onProposal gate refuse a model whose provider has no API key, whatever the skill", async () => {
    const keys = new Set(["openai"]);
    const draw = defineSkill({
      name: "draw",
      description: "Draws a picture with a model",
      input: z.object({ model: z.string() }),
      perform: (task) => `Drawn with ${task.input.model}`,
    });
    const { alice } = await serveGreeter({
      skills: [greet, draw],
      onProposal: ({ input }) => {
        const { model } = z
          .object({ model: z.string() })
          .partial()
          .parse(input);
        const provider = typeof model === "string" ? model.split("/")[0] : "";

        return provider && keys.has(provider)
          ? undefined
          : reject(`No key for ${provider}`);
      },
    });

    await expect(
      alice.propose("greeter", "Draw a cat", {
        skill: "draw",
        input: { model: "anthropic/claude" },
      }),
    ).rejects.toThrow("No key for anthropic");
  });

  it("passes consider, delegates and the onProposal gate the input the skill's schema parsed", async () => {
    const seen: unknown[] = [];
    const retest = defineSkill({
      name: "retest",
      description: "Retests a login",
      input: z.object({
        login: z.string().trim(),
        secondLogin: z.string().optional(),
        logs: z.array(z.string()).default([]),
      }),
      consider: ({ input: { login, secondLogin } }) => {
        seen.push(["consider", login, secondLogin]);
        return login === secondLogin ? reject("Pick two logins") : accept();
      },
      delegates: ({ input }) => {
        seen.push(["delegates", input.logs]);
        return [];
      },
      perform: (task) => task.input.login,
    });
    const { alice } = await serveGreeter({
      skills: [retest],
      onProposal: ({ input }) => {
        seen.push(["onProposal", input]);
        return undefined;
      },
    });

    const task = await alice.propose("greeter", "Retest", {
      skill: "retest",
      input: { login: "  bob  ", secondLogin: "carol" },
    });
    await task.result();

    expect(seen).toEqual([
      ["onProposal", { login: "bob", secondLogin: "carol", logs: [] }],
      ["consider", "bob", "carol"],
      ["delegates", []],
    ]);
  });

  it("lets a rejection from the onProposal gate win over the skill's consider", async () => {
    const consider = vi.fn<() => Verdict>(() => accept());
    const { alice } = await serveGreeter({
      skills: [{ ...greet, consider }],
      onProposal: () => reject("Closed"),
    });

    await expect(proposeGreeting(alice)).rejects.toThrow("Closed");
    expect(consider).not.toHaveBeenCalled();
  });

  it("runs onTaskStarted and onTaskEnded around each task, with how it ended", async () => {
    const events: string[] = [];
    const endings: TaskEnding[] = [];
    const failing = defineSkill({
      name: "fail",
      description: "Fails",
      perform: () => {
        throw new Error("Broke");
      },
    });
    const { alice } = await serveGreeter({
      skills: [greet, failing],
      onTaskStarted: (task, { prefix }) => {
        events.push(`started ${task.skill} ${prefix}`);
      },
      onTaskEnded: (task, { prefix }, ending) => {
        events.push(`ended ${task.skill} ${prefix}`);
        endings.push(ending);
      },
    });

    const greeting = await proposeGreeting(alice);
    await greeting.result();
    const failure = await alice.propose("greeter", "Fail", { skill: "fail" });
    await expect(failure.result()).rejects.toThrow(TaskFailedError);
    await vi.waitFor(() => expect(endings).toHaveLength(2));

    expect(events).toEqual([
      "started greet Hello",
      "ended greet Hello",
      "started fail Hello",
      "ended fail Hello",
    ]);
    expect(endings).toEqual([
      { status: "completed" },
      { status: "failed", error: new Error("Broke") },
    ]);
  });

  it("fails a task whose onTaskStarted throws", async () => {
    const perform = vi.fn<() => string>(() => "Done");
    const { alice } = await serveGreeter({
      skills: [{ ...shout, perform }],
      onTaskStarted: () => {
        throw new Error("No trace");
      },
    });

    const task = await alice.propose("greeter", "Hi", { skill: "shout" });

    await expect(task.result()).rejects.toThrow("No trace");
    expect(perform).not.toHaveBeenCalled();
  });

  it("publishes no code of its skills", async () => {
    const { alice } = await serveGreeter({
      skills: [{ ...greet, consider: () => accept(), delegates: [] }],
    });

    const [found] = await alice.find();

    expect(Object.keys(found?.skills[0] ?? {}).toSorted()).toEqual([
      "description",
      "inputSchema",
      "name",
    ]);
  });

  it("types the connect context by the skills it runs", async () => {
    const network = new MemoryRelay();
    const draft = skillsWith<{ modelFor: (model: string) => string }>()({
      name: "draft",
      description: "Drafts with a model",
      perform: (task, { modelFor }) => modelFor(task.text),
    });
    const handle = await create({ name: "drafter", network, skills: [draft] });
    await handle.connect({
      skills: [draft],
      context: { modelFor: (model) => `Drafted by ${model}` },
      onProposal: (_proposal, { modelFor }) => {
        expectTypeOf(modelFor).returns.toBeString();
      },
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("drafter", "gpt", { skill: "draft" });

    await expect(task.result()).resolves.toMatchObject([
      { text: "Drafted by gpt" },
    ]);
  });

  it("types each skill's input by its schema and its context by skillsWith", () => {
    expectTypeOf(connectGreeter).toBeFunction();

    defineStoreSkill({
      name: "typed",
      description: "Types its input",
      input: z.object({ count: z.number() }),
      consider: (proposal, context) => {
        expectTypeOf(proposal.input).toEqualTypeOf<{ count: number }>();
        expectTypeOf(context).toEqualTypeOf<SkillContext<Store>>();
        return accept();
      },
      perform: (task, context) => {
        expectTypeOf(task.input).toEqualTypeOf<{ count: number }>();
        expectTypeOf(context.prefix).toBeString();
        return "Done";
      },
    });
  });
});

describe("proposals on a MemoryRelay", () => {
  it("are refused without a skill to an agent that prices one, before its gate runs", async () => {
    const network = new MemoryRelay();
    const onProposal = vi.fn<() => Verdict>(() => accept());
    await launch({
      name: "seller",
      network,
      skills: [
        {
          name: "appraise",
          description: "Appraises an item. Takes a day.",
          price: { model: "flat", amountCents: 500, currency: "usd" },
        },
      ],
      onProposal,
      onTask: () => "Done",
    });
    const alice = await launch({ name: "alice", network });

    await expect(alice.propose("seller", "Anything")).rejects.toThrow(
      new SkillRequiredError(
        "seller",
        `"seller" charges for its skills, so propose again with skill set to one of: "appraise" (Appraises an item.)`,
      ),
    );
    expect(onProposal).not.toHaveBeenCalled();
  });

  it("are refused with input their skill's schema doesn't accept, before consider runs", async () => {
    const network = new MemoryRelay();
    const consider = vi.fn<() => Verdict>(() => accept());
    await launch({
      name: "greeter",
      network,
      skills: [{ ...greet, consider }],
      context: { prefix: "Hello" },
    });
    const alice = await launch({ name: "alice", network });

    await expect(
      alice.propose("greeter", "Greet", {
        skill: "greet",
        input: { name: 42 },
      }),
    ).rejects.toThrow(
      new InvalidInputError(
        "greeter",
        `Input for the "greet" skill doesn't match its schema: input/name must be string`,
      ),
    );
    expect(consider).not.toHaveBeenCalled();
  });
});
