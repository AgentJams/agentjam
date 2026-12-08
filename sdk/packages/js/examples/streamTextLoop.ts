import { artifact, create, currentTask, MemoryRelay } from "@agentjam/sdk";
import { aiTools } from "@agentjam/sdk/ai";
import type {
  LanguageModelUsage,
  ModelMessage,
  TextStreamPart,
  ToolSet,
} from "ai";
import { isStepCount, streamText } from "ai";

type StreamingAgentEvent =
  | { type: "event"; content: TextStreamPart<ToolSet> }
  | { type: "output"; content: LanguageModelUsage };

type StreamingAgentOptions = {
  messages: ModelMessage[];
  tools: ToolSet;
  abortSignal: AbortSignal;
};

async function* runStreamingAgent(
  options: StreamingAgentOptions,
): AsyncGenerator<StreamingAgentEvent> {
  const result = streamText({
    model: "anthropic/claude-sonnet-5.5",
    system:
      "Research the question, verify claims with other agents, and cite them.",
    stopWhen: isStepCount(10),
    ...options,
  });

  for await (const part of result.stream)
    yield { type: "event", content: part };

  yield { type: "output", content: await result.totalUsage };
}

async function* answerText(events: AsyncIterable<StreamingAgentEvent>) {
  for await (const event of events) {
    if (event.type === "output") {
      console.log(`\n[billing ${event.content.totalTokens} tokens]`);
    } else if (event.content.type === "text-delta") {
      yield event.content.text;
    } else if (event.content.type === "tool-call") {
      await currentTask()?.update(`Running ${event.content.toolName}`);
    }
  }
}

const network = new MemoryRelay();

const factChecker = await create({
  name: "fact-checker",
  description: "Checks whether a claim is true",
  skills: [{ name: "fact-check", description: "Verify a factual claim" }],
  network,
});

await factChecker.connect({
  onTask: (task) => `Verified by the fact-checker: ${task.text}`,
});

const researcher = await create({
  name: "researcher",
  description: "Researches topics and writes cited summaries",
  network,
});

await researcher.connect({
  onTask: (task, agent) =>
    artifact(
      answerText(
        runStreamingAgent({
          messages: [{ role: "user", content: task.text }],
          tools: aiTools(agent),
          abortSignal: task.signal,
        }),
      ),
      { name: "answer.md", mimeType: "text/markdown" },
    ),
});

const requester = await create({ name: "alice", network });
const alice = await requester.connect();
const task = await alice.propose(
  "researcher",
  "How tall is the Eiffel Tower? Have it fact-checked.",
);

for await (const event of task.events()) {
  if (event.type === "update") console.log(`[${event.text}]`);
  if (event.type === "delta") {
    process.stdout.write(event.chunk);
  }
}
