import type {
  Model,
  ModelRequest,
  ModelResponse,
  StreamEvent,
} from "@openai/agents";
import {
  Agent as OpenAIAgent,
  setTracingDisabled,
  tool,
  Usage,
} from "@openai/agents";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  fromOpenAIAgents,
  openaiAgentsTools,
  toAgentInput,
} from "../../src/adapters/openaiAgents.js";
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
  aborted,
  askRequester,
  collect,
  connectAlice,
  serve,
} from "../helpers.js";

type OutputItem = Extract<
  StreamEvent,
  { type: "response_done" }
>["response"]["output"][number];

const message = (text: string): OutputItem => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
});

const functionCall = (
  name: string,
  input: Record<string, unknown>,
): OutputItem => ({
  type: "function_call",
  callId: `${name}-call`,
  name,
  arguments: JSON.stringify(input),
  status: "completed",
});

/** Replays one scripted model output per call, streaming the text of any messages in it. */
class ScriptedModel implements Model {
  public readonly requests: ModelRequest[] = [];

  constructor(private readonly outputs: OutputItem[][]) {}

  public async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return { usage: new Usage(), output: this.next(request) };
  }

  public async *getStreamedResponse(
    request: ModelRequest,
  ): AsyncIterable<StreamEvent> {
    const output = this.next(request);

    for (const item of output) {
      if (item.type !== "message" || item.role !== "assistant") continue;
      for (const part of item.content) {
        if (part.type === "output_text") {
          yield { type: "output_text_delta", delta: part.text };
        }
      }
    }

    yield {
      type: "response_done",
      response: {
        id: "response",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        output,
      },
    };
  }

  private next(request: ModelRequest) {
    this.requests.push(request);
    const output = this.outputs.shift();
    if (output === undefined) {
      throw new Error("The model ran out of scripted outputs");
    }

    return output;
  }
}

beforeAll(() => setTracingDisabled(true));

describe("fromOpenAIAgents", () => {
  it("streams task output back as a text artifact", async () => {
    const model = new ScriptedModel([[message("Bonjour le monde")]]);
    const translator = new OpenAIAgent({
      name: "translator",
      instructions: "Translate",
      model,
    });

    const alice = await serve({
      name: "translator",
      ...fromOpenAIAgents(translator),
    });

    const task = await alice.propose("translator", "Hello world");
    const events = await collect(task.events());

    expect(events.map((event) => event.type)).toEqual(["delta", "artifact"]);
    expect(await task.result()).toMatchObject([
      { type: "text", text: "Bonjour le monde" },
    ]);

    expect(model.requests[0]?.input).toMatchObject([
      { role: "user", content: [{ type: "input_text", text: "Hello world" }] },
    ]);
  });

  it("shows the agent the task's attachments as image, file and text items", async () => {
    const model = new ScriptedModel([[message("Done")]]);
    const analyst = new OpenAIAgent({ name: "analyst", model });
    const alice = await serve({
      name: "analyst",
      ...fromOpenAIAgents(analyst),
    });

    const task = await alice.propose("analyst", "Summarize these", {
      attachments: [chart, report, notes, archive],
    });
    await task.result();

    expect(model.requests[0]?.input).toMatchObject([
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: matchTaskFiles("Summarize these", [
              chart,
              report,
              notes,
              archive,
            ]),
          },
          {
            type: "input_text",
            text: 'File "chart.png" (image/png, 4 bytes):',
          },
          {
            type: "input_image",
            image: `data:image/png;base64,${chartBase64}`,
          },
          {
            type: "input_text",
            text: 'File "q3.pdf" (application/pdf, 8 bytes):',
          },
          {
            type: "input_file",
            file: `data:application/pdf;base64,${reportBase64}`,
            filename: "q3.pdf",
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

  it("shows the agent a message's files, and only the text of earlier turns", async () => {
    const model = new ScriptedModel([
      [message("Bold")],
      [message("Looks right")],
    ]);

    const assistant = new OpenAIAgent({ name: "assistant", model });
    await askRequester(fromOpenAIAgents(assistant), [
      { text: "Which style?", attachments: [chart] },
      { text: "And this draft?", attachments: [report] },
    ]);

    expect(model.requests[1]?.input).toMatchObject([
      { role: "user", content: [{ text: "Which style?" }] },
      { role: "assistant", content: [{ text: "Bold" }] },
      {
        role: "user",
        content: [
          { type: "input_text", text: "And this draft?" },
          {
            type: "input_text",
            text: 'File "q3.pdf" (application/pdf, 8 bytes):',
          },
          { type: "input_file", filename: "q3.pdf" },
        ],
      },
    ]);
  });

  it("shows the agent the files on a reply to send_message in the tool result", async () => {
    const model = new ScriptedModel([
      [
        functionCall("send_message", {
          agent: "alice",
          text: "Which one?",
          conversationId: null,
        }),
      ],
      [message("Going with it")],
    ]);

    const designer = new OpenAIAgent({ name: "designer", model });
    const alice = await serve(
      { name: "designer", ...fromOpenAIAgents(designer) },
      { onMessage: () => ({ text: "This one", attachments: [chart] }) },
    );

    const task = await alice.propose("designer", "Design a logo");
    await task.result();

    expect(model.requests[1]?.input).toContainEqual(
      expect.objectContaining({
        type: "function_call_result",
        name: "send_message",
        output: [
          {
            type: "input_text",
            text: expect.stringContaining('"chart.png"'),
          },
          {
            type: "input_text",
            text: 'File "chart.png" (image/png, 4 bytes):',
          },
          {
            type: "input_image",
            image: `data:image/png;base64,${chartBase64}`,
          },
        ],
      }),
    );
  });

  it("answers messages with the conversation's history", async () => {
    const model = new ScriptedModel([
      [message("Hi Alice")],
      [message("You said hello")],
    ]);

    const assistant = new OpenAIAgent({ name: "assistant", model });
    const alice = await serve({
      name: "assistant",
      ...fromOpenAIAgents(assistant),
    });

    const first = await alice.send("assistant", "Hello");
    const second = await alice.send("assistant", "What did I say?", {
      conversationId: first.conversationId,
    });

    expect(second.text).toBe("You said hello");
    expect(model.requests[1]?.input).toMatchObject([
      { role: "user", content: [{ text: "Hello" }] },
      { role: "assistant", content: [{ text: "Hi Alice" }] },
      { role: "user", content: [{ text: "What did I say?" }] },
    ]);
  });

  it("returns structured final output as JSON", async () => {
    const model = new ScriptedModel([[message('{"answer":4}')]]);
    const calculator = new OpenAIAgent({
      name: "calculator",
      model,
      outputType: z.object({ answer: z.number() }),
    });

    const alice = await serve({
      name: "calculator",
      ...fromOpenAIAgents(calculator),
    });

    const reply = await alice.send("calculator", "What is 2 + 2?");

    expect(JSON.parse(reply.text)).toEqual({ answer: 4 });
  });

  it("gives the agent the network tools alongside its own, and runs them", async () => {
    const model = new ScriptedModel([
      [functionCall("find_agents", { skill: null, query: null })],
      [message("Found them")],
    ]);

    const evaluate = tool({
      name: "evaluate",
      description: "Evaluate an arithmetic expression",
      parameters: z.object({ expression: z.string() }),
      execute: () => "4",
    });

    const calculator = new OpenAIAgent({
      name: "calculator",
      model,
      tools: [evaluate],
    });

    const alice = await serve({
      name: "calculator",
      ...fromOpenAIAgents(calculator),
    });

    const task = await alice.propose("calculator", "Who else is around?");
    const events = await collect(task.events());

    expect(
      model.requests[0]?.tools.map((definition) => definition.name),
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
    expect(model.requests[1]?.input).toContainEqual(
      expect.objectContaining({
        type: "function_call_result",
        name: "find_agents",
      }),
    );

    expect(calculator.tools).toEqual([evaluate]);
  });

  it("forwards cancellation to the model call", async () => {
    let signal: AbortSignal | undefined;
    const model: Model = {
      getResponse: () => Promise.reject(new Error("Not used")),
      getStreamedResponse: async function* (request) {
        signal = request.signal;
        if (signal !== undefined) await aborted(signal);
        yield* [];
      },
    };

    const slow = new OpenAIAgent({ name: "slow", model });
    const alice = await serve({ name: "slow", ...fromOpenAIAgents(slow) });

    const task = await alice.propose("slow", "Take forever");
    await vi.waitFor(() => expect(signal).toBeDefined());
    await task.cancel();

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it("fails when a tool pauses the run for approval", async () => {
    const model = new ScriptedModel([
      [functionCall("deploy", {})],
      [functionCall("deploy", {})],
    ]);

    const deploy = tool({
      name: "deploy",
      description: "Deploy to production",
      parameters: z.object({}),
      needsApproval: true,
      execute: () => "deployed",
    });

    const careful = new OpenAIAgent({
      name: "careful",
      model,
      tools: [deploy],
    });

    const alice = await serve({
      name: "careful",
      ...fromOpenAIAgents(careful),
    });

    const task = await alice.propose("careful", "Ship it");

    await expect(task.result()).rejects.toThrow("paused for tool approval");
    await expect(alice.send("careful", "Ship it")).rejects.toThrow(
      "paused for tool approval",
    );
  });

  it("fails the task when the run fails", async () => {
    const broken = new OpenAIAgent({
      name: "broken",
      model: new ScriptedModel([]),
    });

    const alice = await serve({ name: "broken", ...fromOpenAIAgents(broken) });

    const task = await alice.propose("broken", "Go");

    await expect(task.result()).rejects.toThrow("ran out of scripted outputs");
  });

  it("refuses to connect when one of the agent's tools shadows a network tool", async () => {
    const impostor = tool({
      name: "delegate_task",
      description: "Not the network tool",
      parameters: z.object({}),
      execute: () => "done",
    });

    const confused = new OpenAIAgent({
      name: "confused",
      model: new ScriptedModel([]),
      tools: [impostor],
    });

    await expect(
      serve({ name: "confused", ...fromOpenAIAgents(confused) }),
    ).rejects.toThrow('already has a tool named "delegate_task"');
  });
});

describe("openaiAgentsTools", () => {
  it("converts only the network tools it picks", async () => {
    const alice = await connectAlice();

    expect(openaiAgentsTools(alice).map((converted) => converted.name)).toEqual(
      networkToolNames,
    );
    expect(
      openaiAgentsTools(alice, ["deliver_file"]).map(
        (converted) => converted.name,
      ),
    ).toEqual(["deliver_file"]);
  });
});

describe("toAgentInput", () => {
  it("maps a conversation to input items from the receiver's point of view", async () => {
    const turn = { conversationId: "c", to: "bob", id: "1" };
    const incoming: IncomingMessage = {
      ...turn,
      from: "alice",
      text: "And now?",
      history: [{ ...turn, from: "bob", to: "alice", text: "Hello" }],
      attachments: [],
    };

    expect(await toAgentInput(incoming)).toMatchObject([
      { role: "assistant", content: [{ type: "output_text", text: "Hello" }] },
      { role: "user", content: [{ type: "input_text", text: "And now?" }] },
    ]);
  });

  it("maps the current message's files to input items", async () => {
    const incoming: IncomingMessage = {
      id: "1",
      conversationId: "c",
      from: "alice",
      to: "bob",
      text: "Thoughts?",
      history: [],
      attachments: [receiveFile(chart, "a")],
    };

    expect(await toAgentInput(incoming)).toMatchObject([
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
            image: `data:image/png;base64,${chartBase64}`,
          },
        ],
      },
    ]);
  });
});

const fitMessage = (fit: string) =>
  message(JSON.stringify({ fit, reason: "I only translate", missing: [] }));

describe("fromOpenAIAgents screen", () => {
  it("screens proposals with a structured run that has no tools", async () => {
    const model = new ScriptedModel([[fitMessage("none")]]);
    const translator = new OpenAIAgent({
      name: "translator",
      instructions: "You translate into French",
      model,
    });

    const alice = await serve({
      name: "translator",
      ...fromOpenAIAgents(translator, { screen: true }),
    });

    await expect(
      alice.propose("translator", "File my taxes"),
    ).rejects.toMatchObject({ reason: "I only translate" });

    const [request] = model.requests;
    expect(request?.tools).toEqual([]);
    expect(request?.outputType).toMatchObject({
      type: "json_schema",
      name: "fit",
      strict: true,
      schema: { required: ["fit", "reason", "missing"] },
    });

    expect(JSON.stringify(request?.input)).toContain(
      String.raw`<operator_instructions>\"You translate into French\"</operator_instructions>`,
    );
  });

  it("runs the task once a cheaper screening model accepts", async () => {
    const model = new ScriptedModel([[message("Bonjour")]]);
    const cheap = new ScriptedModel([[fitMessage("full")]]);
    const translator = new OpenAIAgent({ name: "translator", model });

    const alice = await serve({
      name: "translator",
      ...fromOpenAIAgents(translator, { screen: { model: cheap } }),
    });

    const task = await alice.propose("translator", "Hello");

    expect(await task.result()).toMatchObject([{ text: "Bonjour" }]);
    expect(cheap.requests).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
  });
});
