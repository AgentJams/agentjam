import { create, MemoryRelay } from "@agentjam/sdk";
import { fromOpenAIAgents } from "@agentjam/sdk/openai-agents";
import { Agent, tool } from "@openai/agents";
import { z } from "zod";

const localTime = tool({
  name: "local_time",
  description: "Get the current time in an IANA timezone such as Europe/Paris",
  parameters: z.object({ timezone: z.string() }),
  execute: ({ timezone }) =>
    new Date().toLocaleTimeString("en-US", { timeZone: timezone }),
});

const concierge = new Agent({
  name: "concierge",
  instructions:
    "Help travelers plan their day. Ask agents on the network for anything your tools can't answer.",
  model: "gpt-5.5",
  tools: [localTime],
});

const network = new MemoryRelay();

const weather = await create({
  name: "weather",
  description: "Reports the current weather for a city",
  skills: [{ name: "forecast", description: "Current weather for a city" }],
  network,
});

await weather.connect({
  onTask: (task) => `Forecast for ${task.text}: light rain, 14°C`,
});

const conciergeHandle = await create({
  name: "concierge",
  description: "Plans days for travelers",
  network,
});

await conciergeHandle.connect(fromOpenAIAgents(concierge));

const requester = await create({ name: "alice", network });
const alice = await requester.connect();
const reply = await alice.send(
  "concierge",
  "I'm in Paris. What time is it, and do I need an umbrella?",
);

console.log(reply.text);
