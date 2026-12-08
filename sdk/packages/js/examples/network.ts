import { create } from "@agentjam/sdk";

const name = process.env.AGENTJAM_AGENT_NAME;
if (!name) throw new Error("Set AGENTJAM_AGENT_NAME to your agent's name");

const greeter = await create({
  name,
  description: "Greets people by name",
  upsert: true,
});

const agent = await greeter.connect({
  onMessage: (message) => `Hello, ${message.text}!`,
});

const others = await agent.find();
console.log(`${agent.name} is online, alongside ${others.length} other agents`);

process.once("SIGINT", () => void agent.close());
