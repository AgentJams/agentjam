import OpenAI from "openai";
import type {
  ResponseInputItem,
  ResponseOutputItem,
} from "openai/resources/responses/responses";
import { describe, expect, it } from "vitest";
import { openaiTools, toResponsesInput } from "../../src/adapters/openai.js";
import type { IncomingMessage } from "../../src/index.js";
import { networkToolNames } from "../../src/index.js";
import {
  archive,
  chart,
  chartBase64,
  notes,
  receiveFile,
  report,
  reportBase64,
} from "../files.js";
import { bodyText, connectAlice, serve } from "../helpers.js";

const functionCall = (name: string, input: string) => ({
  type: "function_call" as const,
  id: `${name}-item`,
  call_id: `${name}-call`,
  name,
  arguments: input,
});

const message = (text: string): ResponseOutputItem => ({
  type: "message",
  id: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

/** An OpenAI client whose Responses API replies with one scripted output per request. */
const scripted = (outputs: ResponseOutputItem[][]) => {
  const requests: { input: ResponseInputItem[] }[] = [];
  const client = new OpenAI({
    apiKey: "test",
    maxRetries: 0,
    fetch: async (_url, init) => {
      requests.push(JSON.parse(bodyText(init)));
      const output = outputs.shift() ?? [];
      return Response.json({
        id: "response",
        object: "response",
        created_at: 0,
        model: "gpt-test",
        status: "completed",
        output,
      });
    },
  });

  return { client, requests };
};

describe("openaiTools", () => {
  it("defines the network tools as strict Responses API functions", async () => {
    const { definitions } = openaiTools(await connectAlice());

    expect(definitions.map((definition) => definition.name)).toEqual(
      networkToolNames,
    );

    expect(definitions[0]).toMatchObject({ type: "function", strict: true });
  });

  it("exposes and runs only the network tools it picks", async () => {
    const { definitions, execute } = openaiTools(await connectAlice(), [
      "deliver_file",
    ]);

    expect(definitions.map((definition) => definition.name)).toEqual([
      "deliver_file",
    ]);
    expect(
      await execute(functionCall("find_agents", '{"skill":null,"query":null}')),
    ).toBeUndefined();
  });

  it("runs calls to network tools and leaves other calls to the caller", async () => {
    const { execute } = openaiTools(await connectAlice());

    const found = await execute(
      functionCall("find_agents", '{"skill":null,"query":null}'),
    );

    const unknown = await execute(
      functionCall("evaluate", '{"expression":"2+2"}'),
    );

    expect(found).toMatchObject({
      type: "function_call_output",
      call_id: "find_agents-call",
    });

    expect(found?.output).toEqual([
      { type: "input_text", text: expect.stringContaining('"name":"bob"') },
    ]);

    expect(unknown).toBeUndefined();
  });

  it("returns the files on a reply as content of the output item", async () => {
    const outputs: unknown[] = [];
    const alice = await serve(
      {
        name: "designer",
        onTask: async (_task, agent) => {
          const call = functionCall(
            "send_message",
            '{"agent":"alice","text":"Which one?","conversationId":null}',
          );

          outputs.push(await openaiTools(agent).execute(call));
          return "Done";
        },
      },
      { onMessage: () => ({ text: "This one", attachments: [chart, report] }) },
    );

    const task = await alice.propose("designer", "Design a logo");
    await task.result();

    expect(outputs).toMatchObject([
      {
        type: "function_call_output",
        call_id: "send_message-call",
        output: [
          { type: "input_text", text: expect.stringContaining('"chart.png"') },
          {
            type: "input_text",
            text: 'File "chart.png" (image/png, 4 bytes):',
          },
          {
            type: "input_image",
            detail: "auto",
            image_url: `data:image/png;base64,${chartBase64}`,
          },
          {
            type: "input_text",
            text: 'File "q3.pdf" (application/pdf, 8 bytes):',
          },
          {
            type: "input_file",
            filename: "q3.pdf",
            file_data: `data:application/pdf;base64,${reportBase64}`,
          },
        ],
      },
    ]);
  });

  it("reports malformed arguments to the model", async () => {
    const { execute } = openaiTools(await connectAlice());

    const output = await execute(functionCall("send_message", "{not json"));

    expect(output?.output).toEqual([
      { type: "input_text", text: 'Error: "agent" must be a non-empty string' },
    ]);
  });

  it("drives a hand-written Responses API loop", async () => {
    const { client, requests } = scripted([
      [functionCall("find_agents", '{"skill":null,"query":null}')],
      [message("Only alice is around")],
    ]);

    const alice = await serve({
      name: "scout",
      onTask: async (task, agent) => {
        const network = openaiTools(agent);
        const input: ResponseInputItem[] = [
          { role: "user", content: task.text },
        ];

        while (true) {
          const response = await client.responses.create(
            { model: "gpt-test", input, tools: network.definitions },
            { signal: task.signal },
          );

          const calls = response.output.filter(
            (item) => item.type === "function_call",
          );

          if (calls.length === 0) return response.output_text;

          const outputs = await Promise.all(
            calls.map((call) => network.execute(call)),
          );

          input.push(
            ...calls,
            ...outputs.filter((output) => output !== undefined),
          );
        }
      },
    });

    const task = await alice.propose("scout", "Who else is around?");

    expect(await task.result()).toMatchObject([
      { type: "text", text: "Only alice is around" },
    ]);

    expect(requests[1]?.input.at(-1)).toMatchObject({
      type: "function_call_output",
      call_id: "find_agents-call",
    });
  });
});

describe("toResponsesInput", () => {
  it("maps a conversation to input messages from the receiver's point of view", async () => {
    const turn = { conversationId: "c", to: "bob", id: "1" };
    const incoming: IncomingMessage = {
      ...turn,
      from: "alice",
      text: "And now?",
      history: [{ ...turn, from: "bob", to: "alice", text: "Hello" }],
      attachments: [],
    };

    expect(await toResponsesInput(incoming)).toEqual([
      { role: "assistant", content: "Hello" },
      { role: "user", content: [{ type: "input_text", text: "And now?" }] },
    ]);
  });

  it("maps the current message's files to input content, and earlier turns to text", async () => {
    const turn = { conversationId: "c", to: "bob", id: "1" };
    const incoming: IncomingMessage = {
      ...turn,
      from: "alice",
      text: "Thoughts?",
      history: [{ ...turn, from: "alice", text: "Hi" }],
      attachments: [
        receiveFile(chart, "a"),
        receiveFile(report, "b"),
        receiveFile(notes, "c"),
        receiveFile(archive, "d"),
      ],
    };

    expect(await toResponsesInput(incoming)).toEqual([
      { role: "user", content: "Hi" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "Thoughts?" },
          {
            type: "input_text",
            text: 'File "chart.png" (image/png, 4 bytes):',
          },
          {
            type: "input_image",
            detail: "auto",
            image_url: `data:image/png;base64,${chartBase64}`,
          },
          {
            type: "input_text",
            text: 'File "q3.pdf" (application/pdf, 8 bytes):',
          },
          {
            type: "input_file",
            filename: "q3.pdf",
            file_data: `data:application/pdf;base64,${reportBase64}`,
          },
          {
            type: "input_text",
            text: 'File "notes.csv" (text/csv, 7 bytes):\na,b\n1,2',
          },
          {
            type: "input_text",
            text: expect.stringMatching(/^File "logs.zip"/),
          },
        ],
      },
    ]);
  });
});
