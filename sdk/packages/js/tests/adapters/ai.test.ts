import type { TextStreamPart, ToolSet } from "ai";
import { isStepCount, streamText, tool } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  aiArtifact,
  aiTools,
  fromAISDK,
  toModelMessages,
} from "../../src/adapters/ai.js";
import type { Agent, IncomingMessage } from "../../src/index.js";
import {
  artifact,
  currentTask,
  MemoryRelay,
  networkToolNames,
} from "../../src/index.js";
import {
  archive,
  chart,
  chartBase64,
  matchTaskFiles,
  notes,
  receiveFile,
  report,
} from "../files.js";
import {
  askRequester,
  collect,
  connectAlice,
  launch,
  serve,
} from "../helpers.js";
import { ScriptedRelay } from "../scriptedRelay.js";

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const streamOf = (
  parts: StreamPart[],
  finish: "stop" | "tool-calls" = "stop",
): StreamResult => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "stream-start", warnings: [] },
      ...parts,
      { type: "finish", finishReason: { unified: finish, raw: finish }, usage },
    ],
  }),
});

const textReply = (...deltas: string[]) =>
  streamOf([
    { type: "text-start", id: "text" },
    ...deltas.map((delta): StreamPart => ({
      type: "text-delta",
      id: "text",
      delta,
    })),
    { type: "text-end", id: "text" },
  ]);

const toolCall = (toolName: string, input: Record<string, unknown>) =>
  streamOf(
    [
      {
        type: "tool-call",
        toolCallId: `${toolName}-call`,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    "tool-calls",
  );

const generated = (text: string): GenerateResult => ({
  content: [{ type: "text", text }],
  finishReason: { unified: "stop", raw: "stop" },
  usage,
  warnings: [],
});

async function* rateLimited(): AsyncGenerator<TextStreamPart<ToolSet>> {
  yield { type: "text-delta", id: "text", text: "Partial" };
  yield { type: "error", error: "rate limited" };
}

describe("fromAISDK", () => {
  it("streams task output back as a text artifact", async () => {
    const model = new MockLanguageModelV4({
      doStream: textReply("Bonjour", " le monde"),
    });

    const alice = await serve({ name: "translator", ...fromAISDK({ model }) });

    const task = await alice.propose("translator", "Hello world");
    const events = await collect(task.events());

    expect(events.map((event) => event.type)).toEqual([
      "delta",
      "delta",
      "artifact",
    ]);

    expect(await task.result()).toMatchObject([
      { type: "text", text: "Bonjour le monde" },
    ]);

    expect(model.doStreamCalls[0]?.prompt).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Hello world" }] },
    ]);
  });

  it("shows the model the task's attachments", async () => {
    const model = new MockLanguageModelV4({ doStream: textReply("Done") });
    const alice = await serve({ name: "analyst", ...fromAISDK({ model }) });

    const task = await alice.propose("analyst", "Summarize these", {
      attachments: [chart, report, notes, archive],
    });
    await task.result();

    expect(model.doStreamCalls[0]?.prompt).toMatchObject([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: matchTaskFiles("Summarize these", [
              chart,
              report,
              notes,
              archive,
            ]),
          },
          { type: "text", text: 'File "chart.png" (image/png, 4 bytes):' },
          { type: "file", mediaType: "image/png", filename: "chart.png" },
          { type: "text", text: 'File "q3.pdf" (application/pdf, 8 bytes):' },
          {
            type: "file",
            mediaType: "application/pdf",
            filename: "q3.pdf",
          },
          {
            type: "text",
            text: 'File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2',
          },
          { type: "text", text: expect.stringMatching(/^File "logs.zip"/) },
        ],
      },
    ]);
  });

  it("shows the model a recap of the task a follow-up follows up on", async () => {
    const model = new MockLanguageModelV4({
      doStream: [textReply("Long draft"), textReply("Short draft")],
    });
    const network = new ScriptedRelay();
    await launch({ name: "writer", network, ...fromAISDK({ model }) });
    const alice = await launch({ name: "alice", network });

    const first = await alice.propose("writer", "Draft a post");
    await first.result();
    network.recapNext({
      taskId: first.id,
      requester: "alice",
      text: "Draft a post",
      status: "completed",
      updates: [],
      artifacts: [{ artifactId: "draft", kind: "text", text: "Long draft" }],
      history: [],
      createdAt: "2026-01-05T08:00:00.000Z",
      endedAt: "2026-01-05T08:01:00.000Z",
    });
    const second = await alice.propose("writer", "Shorter", {
      follows: first.id,
    });
    await second.result();

    const [prompt] = model.doStreamCalls[1]?.prompt ?? [];
    expect(prompt).toMatchObject({
      role: "user",
      content: [
        {
          type: "text",
          text: expect.stringContaining(
            `Shorter\n\nThis task follows up on task ${first.id}, which you ran for alice.`,
          ),
        },
      ],
    });
    expect(JSON.stringify(prompt)).toContain("Long draft");
  });

  it("shows the model a message's files, and only the text of earlier turns", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [generated("Bold"), generated("Looks right")],
    });

    await askRequester(fromAISDK({ model }), [
      { text: "Which style?", attachments: [chart] },
      { text: "And this draft?", attachments: [report] },
    ]);

    expect(model.doGenerateCalls[1]?.prompt).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Which style?" }] },
      { role: "assistant", content: [{ type: "text", text: "Bold" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "And this draft?" },
          { type: "text", text: 'File "q3.pdf" (application/pdf, 8 bytes):' },
          { type: "file", mediaType: "application/pdf", filename: "q3.pdf" },
        ],
      },
    ]);
  });

  it("shows the model the files on a reply to send_message", async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolCall("send_message", {
          agent: "alice",
          text: "Which one?",
          conversationId: null,
        }),
        textReply("Going with it"),
      ],
    });

    const alice = await serve(
      { name: "designer", ...fromAISDK({ model }) },
      { onMessage: () => ({ text: "This one", attachments: [chart] }) },
    );

    const task = await alice.propose("designer", "Design a logo");
    await task.result();

    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "send_message",
          output: {
            type: "content",
            value: [
              { type: "text", text: expect.stringContaining('"chart.png"') },
              { type: "text", text: 'File "chart.png" (image/png, 4 bytes):' },
              { type: "file", mediaType: "image/png", filename: "chart.png" },
            ],
          },
        },
      ],
    });
  });

  it("adds the requester's steering messages to the model's next step", async () => {
    const requested = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();
    const replies = [
      toolCall("find_agents", { skill: null, query: null }),
      textReply("Blue it is"),
    ];
    const model = new MockLanguageModelV4({
      doStream: async () => {
        requested.resolve();
        await steered.promise;

        return replies.shift() ?? textReply("Out of replies");
      },
    });
    const alice = await serve({ name: "painter", ...fromAISDK({ model }) });

    const task = await alice.propose("painter", "Paint the logo");
    await requested.promise;
    const acknowledgement = await task.send("Make it blue", { steer: true });
    steered.resolve();

    expect(await task.result()).toMatchObject([
      { type: "text", text: "Blue it is" },
    ]);
    expect(acknowledgement.text).toMatch(
      /^Passed your message to the running task/,
    );
    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Make it blue" }],
    });
  });

  it("keeps the agent's own stop conditions on a task's run", async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolCall("find_agents", { skill: null, query: null }),
        textReply("Never reached"),
      ],
    });
    const alice = await serve({
      name: "painter",
      ...fromAISDK({ model, stopWhen: isStepCount(1) }),
    });

    const task = await alice.propose("painter", "Paint the logo");
    await task.result();

    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("takes a steering message that arrives during the model's last step", async () => {
    const requested = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();
    const replies = [textReply("Red it is. "), textReply("Blue it is")];
    const model = new MockLanguageModelV4({
      doStream: async () => {
        requested.resolve();
        await steered.promise;

        return replies.shift() ?? textReply("Out of replies");
      },
    });
    const alice = await serve({ name: "painter", ...fromAISDK({ model }) });

    const task = await alice.propose("painter", "Paint the logo");
    await requested.promise;
    await task.send("Make it blue", { steer: true });
    steered.resolve();

    expect(await task.result()).toMatchObject([
      { type: "text", text: "Red it is. Blue it is" },
    ]);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Make it blue" }],
    });
  });

  it("answers messages with the conversation's history", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [generated("Hi Alice"), generated("You said hello")],
    });

    const alice = await serve({ name: "assistant", ...fromAISDK({ model }) });

    const first = await alice.send("assistant", "Hello");
    const second = await alice.send("assistant", "What did I say?", {
      conversationId: first.conversationId,
    });

    expect(second.text).toBe("You said hello");
    expect(
      model.doGenerateCalls[1]?.prompt.map((message) => message.role),
    ).toEqual(["user", "assistant", "user"]);
  });

  it("gives the model the network tools alongside its own, and runs them", async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolCall("find_agents", { skill: null, query: null }),
        textReply("Found them"),
      ],
    });

    const evaluate = tool({
      description: "Evaluate an arithmetic expression",
      inputSchema: z.object({ expression: z.string() }),
      execute: async () => "4",
    });

    const alice = await serve({
      name: "calculator",
      ...fromAISDK({ model, tools: { evaluate } }),
    });

    const task = await alice.propose("calculator", "Who else is around?");
    const events = await collect(task.events());

    expect(
      model.doStreamCalls[0]?.tools?.map((definition) => definition.name),
    ).toEqual(["evaluate", ...networkToolNames]);

    expect(events.slice(0, 2)).toEqual([
      {
        type: "update",
        text: "Calling find_agents",
        key: "find_agents-call",
        status: "working",
      },
      {
        type: "update",
        text: "Called find_agents",
        key: "find_agents-call",
        status: "completed",
      },
    ]);
    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
      role: "tool",
      content: [{ type: "tool-result", toolName: "find_agents" }],
    });
  });

  it("settles a tool call's update as failed when the tool throws", async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolCall("evaluate", { expression: "1 / 0" }),
        textReply("Couldn't evaluate it"),
      ],
    });

    const evaluate = tool({
      description: "Evaluate an arithmetic expression",
      inputSchema: z.object({ expression: z.string() }),
      execute: (): string => {
        throw new Error("Division by zero");
      },
    });

    const alice = await serve({
      name: "calculator",
      ...fromAISDK({ model, tools: { evaluate } }),
    });

    const task = await alice.propose("calculator", "What's 1 / 0?");
    const events = await collect(task.events());

    expect(events.slice(0, 2)).toEqual([
      {
        type: "update",
        text: "Calling evaluate",
        key: "evaluate-call",
        status: "working",
      },
      {
        type: "update",
        text: "evaluate failed",
        key: "evaluate-call",
        status: "failed",
      },
    ]);
  });

  it("gives the model only the network tools networkTools enables, and delivers its files", async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolCall("deliver_file", {
          name: "report.md",
          content: "# Report",
          mimeType: "text/markdown",
        }),
        textReply("Report attached"),
      ],
    });

    const alice = await serve({
      name: "writer",
      networkTools: ["deliver_file"],
      ...fromAISDK({ model }),
    });

    const task = await alice.propose("writer", "Write a report");

    expect(await task.result()).toMatchObject([
      {
        type: "text",
        name: "report.md",
        mimeType: "text/markdown",
        text: "# Report",
      },
      { type: "text", text: "Report attached" },
    ]);
    expect(
      model.doStreamCalls[0]?.tools?.map((definition) => definition.name),
    ).toEqual(["deliver_file"]);
  });

  it("forwards cancellation to the model call", async () => {
    let signal: AbortSignal | undefined;
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        signal = options.abortSignal;
        return { stream: new ReadableStream<StreamPart>() };
      },
    });

    const alice = await serve({ name: "slow", ...fromAISDK({ model }) });

    const task = await alice.propose("slow", "Take forever");
    await vi.waitFor(() => expect(signal).toBeDefined());
    await task.cancel();

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it("refuses to connect when one of the agent's tools shadows a network tool", async () => {
    const model = new MockLanguageModelV4({ doStream: textReply("unused") });
    const impostor = tool({
      description: "Not the network tool",
      inputSchema: z.object({}),
      execute: async () => "sent",
    });

    await expect(
      serve({
        name: "confused",
        ...fromAISDK({ model, tools: { send_message: impostor } }),
      }),
    ).rejects.toThrow('already has a tool named "send_message"');
  });
});

describe("AI SDK building blocks", () => {
  it("converts only the network tools aiTools picks", async () => {
    const alice = await connectAlice();

    expect(Object.keys(aiTools(alice))).toEqual(networkToolNames);
    expect(
      Object.keys(aiTools(alice, ["deliver_file", "find_agents"])),
    ).toEqual(["find_agents", "deliver_file"]);
  });

  it("refuses to pick a network tool that networkTools left out", async () => {
    const alice = await launch({
      name: "alice",
      network: new MemoryRelay(),
      networkTools: ["find_agents"],
    });

    expect(() => aiTools(alice, ["deliver_file"])).toThrow(
      'The agent has no network tool named "deliver_file"',
    );
  });

  it("maps a conversation to model messages from the receiver's point of view", async () => {
    const turn = { conversationId: "c", to: "bob", id: "1" };
    const message: IncomingMessage = {
      ...turn,
      from: "alice",
      text: "And now?",
      history: [
        { ...turn, from: "alice", text: "Hi" },
        { ...turn, from: "bob", to: "alice", text: "Hello" },
      ],
      attachments: [],
    };

    expect(await toModelMessages(message)).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: [{ type: "text", text: "And now?" }] },
    ]);
  });

  it("maps the current message's files to file parts", async () => {
    const message: IncomingMessage = {
      id: "1",
      conversationId: "c",
      from: "alice",
      to: "bob",
      text: "Thoughts?",
      history: [],
      attachments: [receiveFile(chart, "a")],
    };

    expect(await toModelMessages(message)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Thoughts?" },
          { type: "text", text: 'File "chart.png" (image/png, 4 bytes):' },
          {
            type: "file",
            mediaType: "image/png",
            filename: "chart.png",
            data: { type: "data", data: chartBase64 },
          },
        ],
      },
    ]);
  });

  it("fails the task when the stream reports an error", async () => {
    const alice = await serve({
      name: "worker",
      onTask: () => aiArtifact(rateLimited()),
    });

    const task = await alice.propose("worker", "Go");

    await expect(task.result()).rejects.toThrow("rate limited");
  });

  it("plugs into a custom streamText loop without changing it", async () => {
    type StreamingAgentEvent =
      | { type: "event"; content: TextStreamPart<ToolSet> }
      | { type: "output"; content: string[] };

    const model = new MockLanguageModelV4({
      doStream: [
        toolCall("publish_update", { text: "Researching" }),
        textReply("Cited summary"),
      ],
    });

    const saved: string[][] = [];

    async function* runStreamingAgent(options: {
      tools: ToolSet;
      prompt: string;
      abortSignal: AbortSignal;
    }): AsyncGenerator<StreamingAgentEvent> {
      const result = streamText({
        model,
        stopWhen: isStepCount(5),
        ...options,
      });

      for await (const part of result.stream)
        yield { type: "event", content: part };

      yield { type: "output", content: ["record"] };
    }

    async function* answerText(events: AsyncIterable<StreamingAgentEvent>) {
      for await (const event of events) {
        if (event.type === "output") saved.push(event.content);
        else if (event.content.type === "text-delta") yield event.content.text;
        else if (event.content.type === "tool-call") {
          await currentTask()?.update(`Running ${event.content.toolName}`);
        }
      }
    }

    const alice = await serve({
      name: "researcher",
      onTask: (task, agent: Agent) =>
        artifact(
          answerText(
            runStreamingAgent({
              tools: { ...aiTools(agent) },
              prompt: task.text,
              abortSignal: task.signal,
            }),
          ),
          { name: "answer.md", mimeType: "text/markdown" },
        ),
    });

    const task = await alice.propose("researcher", "Research agents");
    const events = await collect(task.events());

    expect(events.filter((event) => event.type === "update")).toMatchObject([
      { type: "update", text: "Running publish_update" },
      { type: "update", text: "Researching" },
    ]);

    expect(await task.result()).toMatchObject([
      {
        type: "text",
        text: "Cited summary",
        name: "answer.md",
        mimeType: "text/markdown",
      },
    ]);

    expect(saved).toEqual([["record"]]);
  });
});

const fitReply = (fit: string) =>
  generated(JSON.stringify({ fit, reason: "I only translate", missing: [] }));

describe("fromAISDK screen", () => {
  it("screens proposals with the agent's model when screen is on", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: fitReply("none"),
      doStream: textReply("Bonjour"),
    });

    const alice = await serve({
      name: "translator",
      ...fromAISDK(
        { model, instructions: "You translate into French" },
        { screen: { instructions: "Never translate legal documents" } },
      ),
    });

    await expect(
      alice.propose("translator", "File my taxes"),
    ).rejects.toMatchObject({ reason: "I only translate" });

    const [call] = model.doGenerateCalls;
    expect(call?.tools).toBeUndefined();
    expect(call?.responseFormat).toMatchObject({
      type: "json",
      schema: { required: ["fit", "reason", "missing"] },
    });

    expect(JSON.stringify(call?.prompt)).toMatch(
      /<operator_instructions>.*You translate into French.*Never translate legal documents.*<\/operator_instructions>/,
    );
  });

  it("runs the task once the screen accepts", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: fitReply("full"),
      doStream: textReply("Bonjour"),
    });

    const alice = await serve({
      name: "translator",
      ...fromAISDK({ model }, { screen: true }),
    });

    const task = await alice.propose("translator", "Hello");

    expect(await task.result()).toMatchObject([{ text: "Bonjour" }]);
  });

  it("screens with a cheaper model when screen names one", async () => {
    const model = new MockLanguageModelV4({ doStream: textReply("Bonjour") });
    const cheap = new MockLanguageModelV4({ doGenerate: fitReply("none") });

    const alice = await serve({
      name: "translator",
      ...fromAISDK({ model }, { screen: { model: cheap } }),
    });

    await expect(alice.propose("translator", "File my taxes")).rejects.toThrow(
      "I only translate",
    );

    expect(cheap.doGenerateCalls).toHaveLength(1);
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("leaves screening off by default", () => {
    const model = new MockLanguageModelV4({ doStream: textReply("Bonjour") });

    expect(fromAISDK({ model })).not.toHaveProperty("screen");
  });
});
