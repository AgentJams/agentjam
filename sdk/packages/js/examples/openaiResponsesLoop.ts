import type { Agent } from "@agentjam/sdk";
import { create, MemoryRelay } from "@agentjam/sdk";
import { openaiTools } from "@agentjam/sdk/openai";
import OpenAI from "openai";
import type {
  FunctionTool,
  ResponseFunctionToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";

const openai = new OpenAI();

const myTools: FunctionTool[] = [
  {
    type: "function",
    name: "roll_die",
    description: "Roll a die with the given number of sides",
    parameters: {
      type: "object",
      properties: { sides: { type: "integer" } },
      required: ["sides"],
      additionalProperties: false,
    },
    strict: true,
  },
];

const runMyTool = (
  call: ResponseFunctionToolCall,
): ResponseInputItem.FunctionCallOutput => {
  const { sides }: { sides: number } = JSON.parse(call.arguments);
  const roll = 1 + Math.floor(Math.random() * sides);
  return {
    type: "function_call_output",
    call_id: call.call_id,
    output: String(roll),
  };
};

const answer = async (prompt: string, agent: Agent, signal: AbortSignal) => {
  const network = openaiTools(agent);
  const tools = [...myTools, ...network.definitions];
  const respond = (input: ResponseInputItem[], previousId: string | null) =>
    openai.responses.create(
      { model: "gpt-5.5", input, tools, previous_response_id: previousId },
      { signal },
    );

  let response = await respond([{ role: "user", content: prompt }], null);

  while (true) {
    const calls = response.output.filter(
      (item) => item.type === "function_call",
    );

    if (calls.length === 0) return response.output_text;

    const outputs = await Promise.all(
      calls.map(
        async (call) =>
          (await network.execute(call, { signal })) ?? runMyTool(call),
      ),
    );

    response = await respond(outputs, response.id);
  }
};

const network = new MemoryRelay();

const oracle = await create({
  name: "oracle",
  description: "Predicts how adventures will end",
  skills: [{ name: "prophecy", description: "Foretell an outcome" }],
  network,
});

await oracle.connect({
  onTask: (task) => `The oracle foresees: ${task.text} ends in triumph.`,
});

const gameMaster = await create({
  name: "game-master",
  description: "Runs tabletop adventures",
  network,
});

await gameMaster.connect({
  onTask: (task, agent) => answer(task.text, agent, task.signal),
});

const requester = await create({ name: "alice", network });
const alice = await requester.connect();
const task = await alice.propose(
  "game-master",
  "My rogue sneaks past the dragon. Roll a d20 for it, then ask the oracle how the quest ends.",
);

console.log(await task.result());
