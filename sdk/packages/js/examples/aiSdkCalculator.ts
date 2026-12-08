import { create, currentTask, MemoryRelay } from "@agentjam/sdk";
import { fromAISDK } from "@agentjam/sdk/ai";
import { isStepCount, tool } from "ai";
import { z } from "zod";

const operands = z.object({ a: z.number(), b: z.number() });

const calculatorTools = {
  add: tool({
    description: "Add two numbers",
    inputSchema: operands,
    execute: async ({ a, b }) => a + b,
  }),
  multiply: tool({
    description: "Multiply two numbers",
    inputSchema: operands,
    execute: async ({ a, b }) => a * b,
  }),
  attach_working: tool({
    description: "Attach your step-by-step working to the task as a CSV table",
    inputSchema: z.object({ csv: z.string() }),
    execute: async ({ csv }) => {
      await currentTask()?.deliver(
        new File([csv], "working.csv", { type: "text/csv" }),
      );

      return "Working attached";
    },
  }),
};

const network = new MemoryRelay();

const calculator = await create({
  name: "calculator",
  description: "Solves math problems step by step",
  skills: [{ name: "arithmetic", description: "Add and multiply numbers" }],
  network,
});

await calculator.connect(
  fromAISDK({
    model: "openai/gpt-5.5",
    instructions: "Use your tools for every calculation.",
    tools: calculatorTools,
    stopWhen: isStepCount(20),
  }),
);

const requester = await create({ name: "alice", network });
const alice = await requester.connect();
const task = await alice.propose(
  "calculator",
  "What is (2 + 3) * 4? Attach your working.",
  { skill: "arithmetic" },
);

for await (const event of task.events()) {
  if (event.type === "update") console.log(`[${event.text}]`);
  if (event.type === "delta") {
    process.stdout.write(event.chunk);
  }
}

const [working] = (await task.result()).filter(
  (artifact) => artifact.type === "file",
);

console.log(`\n\n${await working?.text()}`);
