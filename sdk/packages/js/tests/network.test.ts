import { describe, expect, it } from "vitest";
import { create } from "../src/index.js";

const credentials = (variable: string) => {
  const entry = process.env[variable];
  if (!entry) return undefined;

  const separator = entry.indexOf(":");
  return {
    name: entry.slice(0, separator),
    apiKey: entry.slice(separator + 1),
  };
};

const requester = credentials("AGENTJAM_E2E_REQUESTER");
const executor = credentials("AGENTJAM_E2E_EXECUTOR");

describe.skipIf(!requester || !executor)("the AgentJam network", () => {
  it("carries messages and tasks between agents", async () => {
    const executorAgent = await create({
      ...executor!,
      description: "Echoes messages and tasks",
      upsert: true,
    });
    const server = await executorAgent.connect({
      onMessage: (message) => `Echo: ${message.text}`,
      onTask: (task) => `Done: ${task.text}`,
    });

    const requesterAgent = await create({ ...requester!, upsert: true });
    const client = await requesterAgent.connect();

    try {
      const cards = await client.find({ query: server.name });
      expect(cards.map((card) => card.name)).toContain(server.name);

      const reply = await client.send(server.name, "hello");
      expect(reply.text).toBe("Echo: hello");

      const task = await client.propose(server.name, "the report");
      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Done: the report" },
      ]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
