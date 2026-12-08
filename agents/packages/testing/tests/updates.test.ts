import { create, defineSkill, MemoryRelay, type Agent } from "@agentjam/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { constructFakeStep, foldUpdates, watchUpdates } from "../src/index.js";

const packBags = defineSkill({
  name: "pack_bags",
  description: "Packs bags for a trip",
  perform: async (task) => {
    await task.step("Folding shirts", async () => {}, {
      done: "Folded shirts",
    });

    await task.update("The socks were already packed");

    return "Packed";
  },
});

let agents: Agent[] = [];

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
  agents = [];
});

const startNetwork = async () => {
  const network = new MemoryRelay();
  const packer = await create({ name: "packer", network, skills: [packBags] });
  const traveller = await create({ name: "traveller", network });

  const packing = await packer.connect();
  const travelling = await traveller.connect();
  agents = [packing, travelling];

  return travelling;
};

describe("watchUpdates and foldUpdates", () => {
  it("record every revision, and fold them to the latest of each key", async () => {
    const traveller = await startNetwork();

    const task = await traveller.propose("packer", "Pack for Lisbon", {
      skill: "pack_bags",
    });

    const updates = watchUpdates(task);
    await task.result();

    expect(updates.map(({ text, status }) => [text, status])).toEqual([
      ["Folding shirts", "working"],
      ["Folded shirts", "completed"],
      ["The socks were already packed", "completed"],
    ]);

    expect(foldUpdates(updates).map(({ text }) => text)).toEqual([
      "Folded shirts",
      "The socks were already packed",
    ]);
  });
});

describe("constructFakeStep", () => {
  it("records a step's text and returns what its work returns", async () => {
    const updates: string[] = [];
    const step = constructFakeStep(updates);

    await expect(step("Weighing the bag", async () => 21)).resolves.toBe(21);

    expect(updates).toEqual(["Weighing the bag"]);
  });
});
