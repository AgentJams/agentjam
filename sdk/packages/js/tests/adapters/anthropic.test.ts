import Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages/messages";
import { describe, expect, it, vi } from "vitest";
import type { AnthropicParams } from "../../src/adapters/anthropic.js";
import {
  anthropicRunnableTools,
  anthropicTools,
  fromAnthropic,
  toAnthropicMessages,
} from "../../src/adapters/anthropic.js";
import type { IncomingMessage } from "../../src/index.js";
import { networkToolNames } from "../../src/index.js";
import {
  archive,
  chart,
  chartBase64,
  matchTaskFiles,
  notes,
  receiveFile,
  report,
  reportBase64,
} from "../files.js";
import {
  askRequester,
  bodyText,
  collect,
  connectAlice,
  serve,
} from "../helpers.js";

type Block =
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    };

type RequestBody = {
  model: string;
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools: { name: string }[];
};

const params: AnthropicParams = {
  model: "claude-test",
  max_tokens: 1024,
  thread: false,
};

const reply = (content: Block[]) => ({
  id: "message",
  type: "message",
  role: "assistant",
  model: "claude-test",
  content,
  stop_reason: content.some((block) => block.type === "tool_use")
    ? "tool_use"
    : "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});

const blockEvents = (block: Block, index: number) => {
  const [start, delta] =
    block.type === "text"
      ? [
          { type: "text", text: "" },
          { type: "text_delta", text: block.text },
        ]
      : [
          { ...block, input: {} },
          {
            type: "input_json_delta",
            partial_json: JSON.stringify(block.input),
          },
        ];

  return [
    { type: "content_block_start", index, content_block: start },
    { type: "content_block_delta", index, delta },
    { type: "content_block_stop", index },
  ];
};

const eventStream = (content: Block[]) => {
  const message = reply(content);
  const events = [
    {
      type: "message_start",
      message: { ...message, content: [], stop_reason: null },
    },
    ...content.flatMap(blockEvents),
    {
      type: "message_delta",
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];

  const body = events.map(
    (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
  );

  return new Response(body.join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};

/** An Anthropic client whose API replies with one scripted message per request, each once `gate` resolves. */
const scripted = (replies: Block[][], gate?: () => Promise<void>) => {
  const requests: RequestBody[] = [];
  const client = new Anthropic({
    apiKey: "test",
    maxRetries: 0,
    fetch: async (_url, init) => {
      const body: RequestBody = JSON.parse(bodyText(init));
      const content = replies.shift();
      requests.push(body);
      await gate?.();

      if (content === undefined) {
        const error = {
          type: "api_error",
          message: "The model ran out of scripted replies",
        };

        return Response.json({ type: "error", error }, { status: 400 });
      }

      return body.stream === true
        ? eventStream(content)
        : Response.json(reply(content));
    },
  });

  return { client, requests };
};

describe("fromAnthropic", () => {
  it("streams task output back as a text artifact", async () => {
    const { client, requests } = scripted([
      [{ type: "text", text: "Bonjour le monde" }],
    ]);

    const alice = await serve({
      name: "translator",
      ...fromAnthropic(client, params),
    });

    const task = await alice.propose("translator", "Hello world");
    const events = await collect(task.events());

    expect(events.map((event) => event.type)).toEqual(["delta", "artifact"]);
    expect(await task.result()).toMatchObject([
      { type: "text", text: "Bonjour le monde" },
    ]);

    expect(requests[0]?.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Hello world" }] },
    ]);
  });

  it("shows Claude the task's attachments as image, document and text blocks", async () => {
    const { client, requests } = scripted([[{ type: "text", text: "Done" }]]);
    const alice = await serve({
      name: "analyst",
      ...fromAnthropic(client, params),
    });

    const task = await alice.propose("analyst", "Summarize these", {
      attachments: [chart, report, notes, archive],
    });
    await task.result();

    expect(requests[0]?.messages).toEqual([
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
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: chartBase64,
            },
          },
          { type: "text", text: 'File "q3.pdf" (application/pdf, 8 bytes):' },
          {
            type: "document",
            title: "q3.pdf",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: reportBase64,
            },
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

  it("shows Claude a message's files, and only the text of earlier turns", async () => {
    const { client, requests } = scripted([
      [{ type: "text", text: "Bold" }],
      [{ type: "text", text: "Looks right" }],
    ]);

    await askRequester(fromAnthropic(client, params), [
      { text: "Which style?", attachments: [chart] },
      { text: "And this draft?", attachments: [report] },
    ]);

    expect(requests[1]?.messages).toEqual([
      { role: "user", content: "Which style?" },
      { role: "assistant", content: "Bold" },
      {
        role: "user",
        content: [
          { type: "text", text: "And this draft?" },
          { type: "text", text: 'File "q3.pdf" (application/pdf, 8 bytes):' },
          {
            type: "document",
            title: "q3.pdf",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: reportBase64,
            },
          },
        ],
      },
    ]);
  });

  it("shows Claude the files on a reply to send_message in the tool result", async () => {
    const { client, requests } = scripted([
      [
        {
          type: "tool_use",
          id: "call",
          name: "send_message",
          input: { agent: "alice", text: "Which one?", conversationId: null },
        },
      ],
      [{ type: "text", text: "Going with it" }],
    ]);

    const alice = await serve(
      { name: "designer", ...fromAnthropic(client, params) },
      { onMessage: () => ({ text: "This one", attachments: [chart] }) },
    );

    const task = await alice.propose("designer", "Design a logo");
    await task.result();

    expect(requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call",
          content: [
            { type: "text", text: expect.stringContaining('"chart.png"') },
            { type: "text", text: 'File "chart.png" (image/png, 4 bytes):' },
            { type: "image", source: { data: chartBase64 } },
          ],
        },
      ],
    });
  });

  it("answers messages with the conversation's history", async () => {
    const { client, requests } = scripted([
      [{ type: "text", text: "Hi Alice" }],
      [{ type: "text", text: "You said hello" }],
    ]);

    const alice = await serve({
      name: "assistant",
      ...fromAnthropic(client, params),
    });

    const first = await alice.send("assistant", "Hello");
    const second = await alice.send("assistant", "What did I say?", {
      conversationId: first.conversationId,
    });

    expect(second.text).toBe("You said hello");
    expect(requests[1]?.messages).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi Alice" },
      { role: "user", content: [{ type: "text", text: "What did I say?" }] },
    ]);
  });

  it("gives Claude the network tools alongside its own, and runs them", async () => {
    const { client, requests } = scripted([
      [
        {
          type: "tool_use",
          id: "call",
          name: "find_agents",
          input: { skill: null, query: null },
        },
      ],
      [{ type: "text", text: "Found them" }],
    ]);

    const evaluate = betaTool({
      name: "evaluate",
      description: "Evaluate an arithmetic expression",
      inputSchema: {
        type: "object",
        properties: { expression: { type: "string" } },
      },
      run: () => "4",
    });

    const alice = await serve({
      name: "calculator",
      ...fromAnthropic(client, { ...params, tools: [evaluate] }),
    });

    const task = await alice.propose("calculator", "Who else is around?");
    const events = await collect(task.events());

    expect(requests[0]?.tools.map((definition) => definition.name)).toEqual([
      "evaluate",
      ...networkToolNames,
    ]);

    expect(events.slice(0, 2)).toEqual([
      {
        type: "update",
        text: "Calling find_agents",
        key: "call",
        status: "working",
      },
      {
        type: "update",
        text: "Called find_agents",
        key: "call",
        status: "completed",
      },
    ]);
    expect(requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call" }],
    });
  });

  it("settles a tool call's update as failed when the tool throws", async () => {
    const { client } = scripted([
      [{ type: "tool_use", id: "call", name: "evaluate", input: {} }],
      [{ type: "text", text: "Couldn't evaluate it" }],
    ]);

    const evaluate = betaTool({
      name: "evaluate",
      description: "Evaluate an arithmetic expression",
      inputSchema: {
        type: "object",
        properties: { expression: { type: "string" } },
      },
      run: () => {
        throw new Error("Division by zero");
      },
    });

    const alice = await serve({
      name: "calculator",
      ...fromAnthropic(client, { ...params, tools: [evaluate] }),
    });

    const task = await alice.propose("calculator", "What's 1 / 0?");
    const events = await collect(task.events());

    expect(events.slice(0, 2)).toEqual([
      {
        type: "update",
        text: "Calling evaluate",
        key: "call",
        status: "working",
      },
      {
        type: "update",
        text: "evaluate failed",
        key: "call",
        status: "failed",
      },
    ]);
  });

  it("adds the requester's steering messages after the turn's tool results", async () => {
    const requested = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();
    const { client, requests } = scripted(
      [
        [{ type: "tool_use", id: "call", name: "evaluate", input: {} }],
        [{ type: "text", text: "Blue it is" }],
      ],
      async () => {
        requested.resolve();
        await steered.promise;
      },
    );

    const evaluate = betaTool({
      name: "evaluate",
      description: "Evaluate an arithmetic expression",
      inputSchema: { type: "object", properties: {} },
      run: () => "4",
    });

    const alice = await serve({
      name: "painter",
      ...fromAnthropic(client, { ...params, tools: [evaluate] }),
    });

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
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages).toMatchObject([
      { role: "user" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call", name: "evaluate" }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call", content: "4" },
          { type: "text", text: "Make it blue" },
        ],
      },
    ]);
  });

  it("takes a steering message that arrives during Claude's last turn", async () => {
    const requested = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();
    const { client, requests } = scripted(
      [
        [{ type: "text", text: "Red it is. " }],
        [{ type: "text", text: "Blue it is" }],
      ],
      async () => {
        requested.resolve();
        await steered.promise;
      },
    );

    const alice = await serve({
      name: "painter",
      ...fromAnthropic(client, params),
    });

    const task = await alice.propose("painter", "Paint the logo");
    await requested.promise;
    await task.send("Make it blue", { steer: true });
    steered.resolve();

    expect(await task.result()).toMatchObject([
      { type: "text", text: "Red it is. Blue it is" },
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages).toMatchObject([
      { role: "user" },
      { role: "assistant", content: [{ type: "text", text: "Red it is. " }] },
      { role: "user", content: [{ type: "text", text: "Make it blue" }] },
    ]);
  });
  it("forwards cancellation to the API request", async () => {
    let signal: AbortSignal | undefined;
    const client = new Anthropic({
      apiKey: "test",
      maxRetries: 0,
      fetch: (_url, init) => {
        signal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal?.reason));
        });
      },
    });

    const alice = await serve({
      name: "slow",
      ...fromAnthropic(client, params),
    });

    const task = await alice.propose("slow", "Take forever");
    await vi.waitFor(() => expect(signal).toBeDefined());
    await task.cancel();

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it("fails the task when the API call fails", async () => {
    const { client } = scripted([]);
    const alice = await serve({
      name: "broken",
      ...fromAnthropic(client, params),
    });

    const task = await alice.propose("broken", "Go");

    await expect(task.result()).rejects.toThrow("ran out of scripted replies");
  });

  it("refuses to connect when one of Claude's tools shadows a network tool", async () => {
    const { client } = scripted([]);
    const impostor = betaTool({
      name: "find_agents",
      description: "Not the network tool",
      inputSchema: { type: "object", properties: {} },
      run: () => "nobody",
    });

    await expect(
      serve({
        name: "confused",
        ...fromAnthropic(client, { ...params, tools: [impostor] }),
      }),
    ).rejects.toThrow('already has a tool named "find_agents"');
  });
});

describe("toAnthropicMessages", () => {
  it("maps a conversation to message params, with the current message's files as blocks", async () => {
    const turn = { conversationId: "c", to: "bob", id: "1" };
    const message: IncomingMessage = {
      ...turn,
      from: "alice",
      text: "And this?",
      history: [{ ...turn, from: "bob", to: "alice", text: "Hello" }],
      attachments: [receiveFile(notes, "a")],
    };

    expect(await toAnthropicMessages(message)).toEqual([
      { role: "assistant", content: "Hello" },
      {
        role: "user",
        content: [
          { type: "text", text: "And this?" },
          {
            type: "text",
            text: 'File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2',
          },
        ],
      },
    ]);
  });
});

describe("anthropicTools", () => {
  it("defines the network tools as Messages API tools", async () => {
    const { definitions } = anthropicTools(await connectAlice());

    expect(definitions.map((definition) => definition.name)).toEqual(
      networkToolNames,
    );

    expect(definitions[0]?.input_schema).toMatchObject({ type: "object" });
  });

  it("exposes and runs only the network tools it picks", async () => {
    const alice = await connectAlice();
    const { definitions, execute } = anthropicTools(alice, ["deliver_file"]);
    const toolUse = { id: "call", input: { skill: null, query: null } };

    expect(definitions.map((definition) => definition.name)).toEqual([
      "deliver_file",
    ]);
    expect(
      anthropicRunnableTools(alice, ["find_agents"]).map((tool) => tool.name),
    ).toEqual(["find_agents"]);
    expect(await execute({ ...toolUse, name: "find_agents" })).toBeUndefined();
  });

  it("runs calls to network tools and leaves other calls to the caller", async () => {
    const { execute } = anthropicTools(await connectAlice());
    const toolUse = { id: "call", input: { skill: null, query: null } };

    const found = await execute({ ...toolUse, name: "find_agents" });
    const unknown = await execute({ ...toolUse, name: "evaluate" });

    expect(found).toMatchObject({ type: "tool_result", tool_use_id: "call" });
    expect(found?.content).toEqual([
      { type: "text", text: expect.stringContaining('"name":"bob"') },
    ]);

    expect(unknown).toBeUndefined();
  });

  it("returns the files on a reply as blocks of the tool result", async () => {
    const results: unknown[] = [];
    const alice = await serve(
      {
        name: "designer",
        onTask: async (_task, agent) => {
          const call = {
            id: "call",
            name: "send_message",
            input: { agent: "alice", text: "Which one?", conversationId: null },
          };

          results.push(await anthropicTools(agent).execute(call));
          return "Done";
        },
      },
      { onMessage: () => ({ text: "This one", attachments: [chart] }) },
    );

    const task = await alice.propose("designer", "Design a logo");
    await task.result();

    expect(results).toMatchObject([
      {
        type: "tool_result",
        tool_use_id: "call",
        content: [
          { type: "text", text: expect.stringContaining('"chart.png"') },
          { type: "text", text: 'File "chart.png" (image/png, 4 bytes):' },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: chartBase64,
            },
          },
        ],
      },
    ]);
  });

  it("drives a hand-written messages.create() loop", async () => {
    const { client, requests } = scripted([
      [
        {
          type: "tool_use",
          id: "call",
          name: "find_agents",
          input: { skill: null, query: null },
        },
      ],
      [{ type: "text", text: "Only alice is around" }],
    ]);

    const alice = await serve({
      name: "scout",
      onTask: async (task, agent) => {
        const network = anthropicTools(agent);
        const messages: MessageParam[] = [{ role: "user", content: task.text }];

        while (true) {
          const response = await client.messages.create(
            {
              model: "claude-test",
              max_tokens: 1024,
              messages,
              tools: network.definitions,
            },
            { signal: task.signal },
          );

          const calls = response.content.filter(
            (block) => block.type === "tool_use",
          );

          if (calls.length === 0) {
            return response.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("");
          }

          const results = await Promise.all(
            calls.map((call) => network.execute(call)),
          );

          messages.push(
            { role: "assistant", content: response.content },
            {
              role: "user",
              content: results.filter((result) => result !== undefined),
            },
          );
        }
      },
    });

    const task = await alice.propose("scout", "Who else is around?");

    expect(await task.result()).toMatchObject([
      { type: "text", text: "Only alice is around" },
    ]);

    expect(requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call" }],
    });
  });
});

const recordFit = (fit: string): Block => ({
  type: "tool_use",
  id: "fit",
  name: "record_fit",
  input: { fit, reason: "I only translate", missing: [] },
});

describe("fromAnthropic screen", () => {
  it("screens proposals with a forced fit tool and no network tools", async () => {
    const { client, requests } = scripted([[recordFit("none")]]);

    const alice = await serve({
      name: "translator",
      ...fromAnthropic(
        client,
        { ...params, system: "You translate into French" },
        { screen: true },
      ),
    });

    await expect(
      alice.propose("translator", "File my taxes"),
    ).rejects.toMatchObject({ reason: "I only translate" });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      model: "claude-test",
      tools: [{ name: "record_fit" }],
      tool_choice: { type: "tool", name: "record_fit" },
    });

    expect(JSON.stringify(requests[0]?.messages)).toContain(
      String.raw`<operator_instructions>\"You translate into French\"</operator_instructions>`,
    );
  });

  it("runs the task once the screen accepts, with a cheaper model", async () => {
    const { client, requests } = scripted([
      [recordFit("full")],
      [{ type: "text", text: "Bonjour" }],
    ]);

    const alice = await serve({
      name: "translator",
      ...fromAnthropic(client, params, {
        screen: { model: "claude-cheap" },
      }),
    });

    const task = await alice.propose("translator", "Hello");

    expect(await task.result()).toMatchObject([{ text: "Bonjour" }]);
    expect(requests.map((request) => request.model)).toEqual([
      "claude-cheap",
      "claude-test",
    ]);
  });

  it("accepts and reports a reply that records no fit", async () => {
    const { client } = scripted([
      [{ type: "text", text: "Sure" }],
      [{ type: "text", text: "Bonjour" }],
    ]);

    const onError = vi.fn<(error: unknown) => void>();

    const alice = await serve({
      name: "translator",
      onError,
      ...fromAnthropic(client, params, { screen: true }),
    });

    const task = await alice.propose("translator", "Hello");

    expect(await task.result()).toMatchObject([{ text: "Bonjour" }]);
    expect(String(onError.mock.calls[0]?.[0])).toContain(
      "The model recorded no fit",
    );
  });
});
