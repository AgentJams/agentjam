import { describe, expect, it } from "vitest";
import type { Envelope, Proposal, Skill } from "../src/index.js";
import { accept, create, MemoryRelay } from "../src/index.js";
import { launch } from "./helpers.js";

const audit: Skill = {
  name: "audit",
  description: "Audits the books. Runs only as a step of a report.",
  visibility: "private",
  perform: () => "Audited",
};

const report: Skill = {
  name: "report",
  description: "Reports on the books",
  price: { model: "flat", amountCents: 100, currency: "usd" },
  perform: () => "Reported",
};

/** Connects a "bob" with a private and a public skill on a fresh relay, along with an "alice" to propose to it. */
const serveBob = async () => {
  const network = new MemoryRelay();
  const bob = await launch({ name: "bob", network, skills: [audit, report] });
  const alice = await launch({ name: "alice", network });

  return { network, bob, alice };
};

const proposal = (fields: Partial<Proposal>): Proposal => ({
  from: "alice",
  principal: "guest:alice",
  text: "Audit the books",
  input: undefined,
  attachments: [],
  ...fields,
});

describe("private skills", () => {
  it("publish their visibility on the agent's own card", async () => {
    const { bob } = await serveBob();

    expect(bob.card.skills.map(({ visibility }) => visibility)).toEqual([
      "private",
      undefined,
    ]);
  });

  it("read as missing to another agent in checkProposal", async () => {
    const { bob } = await serveBob();

    expect(bob.checkProposal(proposal({ skill: "audit" }))).toEqual({
      accepted: false,
      reason: '"bob" has no "audit" skill',
    });
    expect(
      bob.checkProposal(proposal({ from: "bob", skill: "audit" })),
    ).toEqual(accept());
  });

  it("are left out of the skills a proposal naming none is told to pick from", async () => {
    const { bob } = await serveBob();

    expect(bob.checkProposal(proposal({}))).toEqual({
      accepted: false,
      reason:
        '"bob" charges for its skills, so propose again with skill set to one of: "report" (Reports on the books)',
    });
  });

  it("run when the agent proposes them to itself", async () => {
    const { bob } = await serveBob();

    const task = await bob.propose("bob", "Audit the books", {
      skill: "audit",
    });

    await expect(task.result()).resolves.toMatchObject([{ text: "Audited" }]);
  });

  it("are refused by a MemoryRelay before the executor sees another agent's proposal", async () => {
    const network = new MemoryRelay();
    await create({ name: "bob", network, skills: [audit] });
    const received: Envelope[] = [];
    await network.connect("bob", async (envelope) => {
      received.push(envelope);
    });
    const alice = await launch({ name: "alice", network });

    await expect(
      alice.propose("bob", "Audit the books", { skill: "audit" }),
    ).rejects.toThrow('"bob" has no "audit" skill');
    expect(received).toEqual([]);
  });

  it("are hidden from other agents' discovery by a MemoryRelay", async () => {
    const { alice } = await serveBob();

    const [card] = await alice.find({ query: "bob" });

    expect(card?.skills.map(({ name }) => name)).toEqual(["report"]);
    await expect(alice.find({ skill: "audit" })).resolves.toEqual([]);
  });
});
