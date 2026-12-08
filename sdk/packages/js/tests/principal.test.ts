import { describe, expect, it, vi } from "vitest";
import type {
  IncomingTask,
  Proposal,
  Skill,
  TriggerSchedule,
} from "../src/index.js";
import { accept, MemoryRelay } from "../src/index.js";
import { launch, manualRelay } from "./helpers.js";

/** A skill that runs once, or on each new email from a sender, which records the schedules it starts. */
const constructTriage = (started: TriggerSchedule[]): Skill => ({
  name: "triage",
  description: "Triages email",
  triggers: {
    "new-email": {
      description: "Fires for each new email from a sender",
      config: {
        type: "object",
        properties: { from: { type: "string" } },
        required: ["from"],
      },
      onScheduleActive: (schedule) => {
        started.push(schedule);
      },
    },
  },
});

/** Connects an "inbox" that records what it's proposed, runs and starts, then has alice propose and schedule it. */
const recordPrincipals = async (network: MemoryRelay) => {
  const proposals: Proposal[] = [];
  const tasks: IncomingTask[] = [];
  const schedules: TriggerSchedule[] = [];
  await launch({
    name: "inbox",
    network,
    skills: [constructTriage(schedules)],
    onProposal: (proposal) => {
      proposals.push(proposal);

      return accept();
    },
    onTask: (task) => {
      tasks.push(task);

      return "Triaged";
    },
  });
  const alice = await launch({ name: "alice", network });

  await (await alice.propose("inbox", "Triage", { skill: "triage" })).result();
  const schedule = await alice.schedule("inbox", "Triage my email", {
    skill: "triage",
    trigger: { name: "new-email", config: { from: "boss@acme.com" } },
  });
  await vi.waitFor(() => expect(schedules).toHaveLength(1));
  await schedule.end();

  return {
    proposals: proposals.map(({ principal }) => principal),
    tasks: tasks.map(({ principal }) => principal),
    schedules: schedules.map(({ principal }) => principal),
  };
};

describe("principal", () => {
  it("is the proposer as a guest on a MemoryRelay that names no human behind it", async () => {
    const principals = await recordPrincipals(new MemoryRelay());

    expect(principals).toEqual({
      proposals: ["guest:alice", "guest:alice"],
      tasks: ["guest:alice"],
      schedules: ["guest:alice"],
    });
  });

  it("is the email of the human a MemoryRelay names behind the proposer", async () => {
    const network = new MemoryRelay({ humans: { alice: "ada@example.com" } });

    const principals = await recordPrincipals(network);

    expect(principals).toEqual({
      proposals: ["ada@example.com", "ada@example.com"],
      tasks: ["ada@example.com"],
      schedules: ["ada@example.com"],
    });
  });

  it("is the email of the human behind the chain's first proposer on the tasks delegated down it", async () => {
    const network = new MemoryRelay({ humans: { alice: "ada@example.com" } });
    const principals: string[] = [];
    await launch({
      name: "translator",
      network,
      onTask: (task) => {
        principals.push(task.principal);

        return "Bonjour";
      },
    });
    await launch({
      name: "planner",
      network,
      onTask: async (task, agent) => {
        principals.push(task.principal);
        await (await agent.propose("translator", task.text)).result();

        return "Translated";
      },
    });
    const alice = await launch({ name: "alice", network });

    await (await alice.propose("planner", "Hello")).result();

    expect(principals).toEqual(["ada@example.com", "ada@example.com"]);
  });

  it("falls back to the proposer as a guest when the relay sends none", async () => {
    const { relay, deliver } = manualRelay();
    const proposals: Proposal[] = [];
    const tasks: IncomingTask[] = [];
    await launch({
      name: "bob",
      network: relay,
      onProposal: (proposal) => {
        proposals.push(proposal);

        return accept();
      },
      onTask: (task) => {
        tasks.push(task);

        return "Done";
      },
    });

    await deliver({
      type: "task.propose",
      id: "t1",
      from: "alice",
      to: "bob",
      text: "Do it",
    });
    await vi.waitFor(() => expect(tasks).toHaveLength(1));

    expect(proposals[0]!.principal).toBe("guest:alice");
    expect(tasks[0]!.principal).toBe("guest:alice");
  });
});
