import { describe, expect, it, vi } from "vitest";
import type {
  Envelope,
  Proposal,
  Skill,
  Trigger,
  Verdict,
} from "../src/index.js";
import { accept, create, MemoryRelay } from "../src/index.js";
import { launch, type LaunchOptions } from "./helpers.js";

const daily = { expression: "0 9 * * *" };

const newFiling: Trigger = {
  description: "Fires for each new filing",
  config: { type: "object" },
  onScheduleActive: () => {},
};

const notarize: Skill = {
  name: "notarize",
  description: "Notarizes a document",
  runsAs: ["oneOff", "cron"],
};

const watch: Skill = {
  name: "watch",
  description: "Watches filings",
  runsAs: ["trigger"],
  triggers: { "new-filing": newFiling },
};

const bookFlight: Skill = {
  name: "Book Flight",
  description: "Books a flight",
  runsAs: ["oneOff"],
};

/** Connects a "notary" with the run-mode skills on a fresh relay, along with an "alice" to propose to it. */
const serveNotary = async (options: Partial<LaunchOptions> = {}) => {
  const network = new MemoryRelay();
  const notary = await launch({
    name: "notary",
    network,
    skills: [notarize, watch, bookFlight],
    onTask: () => "Done",
    ...options,
  });
  const alice = await launch({ name: "alice", network });

  return { network, notary, alice };
};

const proposal = (fields: Partial<Proposal>): Proposal => ({
  from: "alice",
  principal: "guest:alice",
  text: "Notarize this",
  input: undefined,
  attachments: [],
  ...fields,
});

describe("run modes", () => {
  it("publish the modes a skill runs as on its card", async () => {
    const { notary } = await serveNotary();

    expect(notary.card.skills.map(({ runsAs }) => runsAs)).toEqual([
      ["oneOff", "cron"],
      ["trigger"],
      ["oneOff"],
    ]);
  });

  it("refuse a schedule on a trigger for a skill that runs only once or on a cron", async () => {
    const { alice } = await serveNotary();

    await expect(
      alice.schedule("notary", "Notarize filings", {
        skill: "notarize",
        trigger: { name: "new-filing", config: {} },
      }),
    ).rejects.toThrow(
      `The "notarize" skill runs only as a one-off task or a cron schedule, so it can't be scheduled on a trigger`,
    );
  });

  it("refuse a one-off task of a skill that runs only on a trigger", async () => {
    const { alice } = await serveNotary();

    await expect(
      alice.propose("notary", "Watch filings", { skill: "watch" }),
    ).rejects.toThrow(
      `The "watch" skill runs only as a triggered schedule, so it can't run as a one-off task`,
    );
  });

  it("refuse a cron schedule of a skill that runs only as a one-off task", async () => {
    const { alice } = await serveNotary();

    await expect(
      alice.schedule("notary", "Book daily", {
        skill: "Book Flight",
        cron: daily,
      }),
    ).rejects.toThrow(
      `The "Book Flight" skill runs only as a one-off task, so it can't be scheduled on a cron`,
    );
  });

  it("run the work a skill's modes allow", async () => {
    const { alice } = await serveNotary();

    const task = await alice.propose("notary", "Book", {
      skill: "Book Flight",
    });
    const schedule = await alice.schedule("notary", "Watch", {
      skill: "watch",
      trigger: { name: "new-filing", config: {} },
    });

    await expect(task.result()).resolves.toHaveLength(1);
    expect(schedule.id).toBeTypeOf("string");
  });

  it("refuse a disallowed mode in checkProposal, before onProposal sees it", async () => {
    const onProposal = vi.fn<() => Verdict>(() => accept());
    const { notary } = await serveNotary({ onProposal });

    expect(
      notary.checkProposal(
        proposal({
          skill: "notarize",
          trigger: { name: "new-filing", config: {} },
        }),
      ),
    ).toEqual({
      accepted: false,
      reason: `The "notarize" skill runs only as a one-off task or a cron schedule, so it can't be scheduled on a trigger`,
    });
    expect(
      notary.checkProposal(
        proposal({ skill: "notarize", cron: { ...daily, timeZone: "UTC" } }),
      ),
    ).toEqual(accept());
    expect(onProposal).not.toHaveBeenCalled();
  });

  it("are enforced by a MemoryRelay before the executor sees the proposal", async () => {
    const network = new MemoryRelay();
    await create({ name: "notary", network, skills: [notarize] });
    const received: Envelope[] = [];
    await network.connect("notary", async (envelope) => {
      received.push(envelope);
    });
    const alice = await launch({ name: "alice", network });

    await expect(
      alice.schedule("notary", "Notarize filings", {
        skill: "notarize",
        trigger: { name: "new-filing", config: {} },
      }),
    ).rejects.toThrow(`so it can't be scheduled on a trigger`);
    expect(received).toEqual([]);
  });

  it("must list known modes once, and a trigger to run on", async () => {
    const network = new MemoryRelay();
    const createNotary = (skill: Skill) =>
      create({ name: "notary", network, skills: [skill] });

    await expect(createNotary({ ...notarize, runsAs: [] })).rejects.toThrow(
      `The "notarize" skill must list each of its run modes once`,
    );
    await expect(
      createNotary({ ...notarize, runsAs: ["cron", "cron"] }),
    ).rejects.toThrow(
      `The "notarize" skill must list each of its run modes once`,
    );
    await expect(createNotary({ ...watch, triggers: {} })).rejects.toThrow(
      `The "watch" skill runs on a trigger, so it must declare at least one`,
    );
  });
});
