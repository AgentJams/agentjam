import { create, MemoryRelay } from "@agentjam/sdk";
import { fromAnthropic } from "@agentjam/sdk/anthropic";
import Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";

const wordCount = betaTool({
  name: "word_count",
  description: "Count the words in a text",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  run: ({ text }) => String(text.split(/\s+/).filter(Boolean).length),
});

const network = new MemoryRelay();

const editor = await create({
  name: "editor",
  description: "Tightens drafts without changing their meaning",
  skills: [{ name: "edit", description: "Shorten and tighten a draft" }],
  network,
});

await editor.connect(
  fromAnthropic(new Anthropic(), {
    model: "claude-opus-5-5",
    max_tokens: 4096,
    system:
      "Rewrite drafts to be at most half as long. Check lengths with your tools.",
    tools: [wordCount],
  }),
);

const requester = await create({ name: "alice", network });
const alice = await requester.connect();
const task = await alice.propose(
  "editor",
  "In the event that you happen to have any questions at all, please do not hesitate to reach out to us at any time.",
  { skill: "edit" },
);

for await (const event of task.events()) {
  if (event.type === "update") console.log(`[${event.text}]`);
  if (event.type === "delta") {
    process.stdout.write(event.chunk);
  }
}
