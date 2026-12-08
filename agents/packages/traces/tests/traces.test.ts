import { useMemoryMongo } from "@agentjam/lib-testing";
import { APICallError } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoTraceStore } from "../src/commands.js";
import { TraceServices } from "../src/services.js";
import { traceLines } from "../src/utils.js";
import {
  database,
  DIRECTOR,
  scriptedModel,
  startAgent,
  store,
  textStep,
  toolCallStep,
} from "./fakes.js";

useMemoryMongo(database, { clearAfterEach: true });

const network = { close: async () => {} };

afterEach(async () => {
  await network.close();
});

const start = async (...args: Parameters<typeof startAgent>) => {
  const started = await startAgent(...args);

  network.close = started.close;

  return started;
};

const endedTrace = (taskId: string) =>
  vi.waitFor(async () => {
    const trace = await store.trace(taskId);

    expect(trace?.endedAt).toBeDefined();

    return trace;
  });

describe("TraceServices", () => {
  it("records every step, tool call and note of a task, and keeps the director's conversation", async () => {
    const { propose } = await start(
      scriptedModel([
        toolCallStep("lookup", { word: "hola" }),
        textStep("Hola means hello"),
      ]),
    );

    const task = await propose("What does hola mean?");

    await task.result();

    const trace = await endedTrace(task.id);
    const events = await store.events(task.id);
    const conversation = await store.conversation(task.id, DIRECTOR);

    expect(trace).toMatchObject({
      agent: "tracer",
      skill: "Chat",
      requester: "requester",
      text: "What does hola mean?",
      attempt: 1,
      status: "completed",
    });

    expect(events.map(({ kind }) => kind)).toEqual([
      "record",
      "step_start",
      "tool",
      "step_end",
      "step_start",
      "step_end",
      "call_end",
    ]);

    expect(events.map(({ seq }) => seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);

    expect(events[1]).toMatchObject({
      functionId: DIRECTOR,
      stepNumber: 0,
      payload: {
        offset: 0,
        messages: [{ role: "user", content: "What does hola mean?" }],
      },
    });

    expect(events[4]).toMatchObject({
      stepNumber: 1,
      payload: { offset: 3, messages: [] },
    });

    expect(await TraceServices.records(store, task.id)).toEqual([
      { note: "starting" },
    ]);

    expect(conversation?.steps).toBe(2);

    expect(conversation?.messages.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
  });

  it("records the provider's error when a step fails, and fails the trace with it", async () => {
    const { propose } = await start(
      scriptedModel(() => {
        throw new APICallError({
          message: "Invalid body: failed to parse JSON value",
          url: "https://api.example.com/v1/responses",
          requestBodyValues: {},
          statusCode: 400,
          responseHeaders: { "x-request-id": "req_123" },
          responseBody: '{"error":"bad json"}',
          isRetryable: false,
        });
      }),
    );

    const task = await propose("What does hola mean?");

    await expect(task.result()).rejects.toThrow("failed to parse JSON value");

    const trace = await endedTrace(task.id);
    const events = await store.events(task.id);
    const failed = events.find(({ kind }) => kind === "step_error");

    expect(trace?.status).toBe("failed");

    expect(failed?.payload).toMatchObject({
      error: {
        message: "Invalid body: failed to parse JSON value",
        statusCode: 400,
        requestId: "req_123",
        responseBody: '{"error":"bad json"}',
      },
      messages: [{ role: "user", content: "What does hola mean?" }],
    });
  });

  it("reads a trace back as its header and a timeline of its steps, tool calls and notes", async () => {
    const { propose } = await start(
      scriptedModel([
        toolCallStep("lookup", { word: "hola" }),
        textStep("Hola means hello"),
      ]),
    );

    const task = await propose("What does hola mean?");

    await task.result();

    const lines = traceLines(
      (await endedTrace(task.id))!,
      await store.events(task.id),
    );

    expect(lines[0]).toBe(`tracer Chat ${task.id}`);

    expect(lines[1]).toMatch(
      /^Status: completed on attempt 1, started .+, took /,
    );

    expect(lines).toContain("Request: What does hola mean?");

    expect(lines.slice(6)).toEqual([
      expect.stringMatching(/attempt 1 host recorded {"note":"starting"}$/),
      expect.stringMatching(
        /director step 0 started on .+ with 1 new messages$/,
      ),
      expect.stringMatching(/director ran lookup in \d+ms$/),
      expect.stringMatching(/director step 0 ended \(tool-calls\)/),
      expect.stringMatching(
        /director step 1 started on .+ with 0 new messages$/,
      ),
      expect.stringMatching(/director step 1 ended \(stop\)/),
      expect.stringMatching(/director finished after 2 steps \(stop\)$/),
    ]);
  });

  it("names the failed request's status, request id and response in a trace's timeline", async () => {
    const { propose } = await start(
      scriptedModel(() => {
        throw new APICallError({
          message: "Invalid body: failed to parse JSON value",
          url: "https://api.example.com/v1/responses",
          requestBodyValues: {},
          statusCode: 400,
          responseHeaders: { "x-request-id": "req_123" },
          responseBody: '{"error":"bad json"}',
          isRetryable: false,
        });
      }),
    );

    const task = await propose("What does hola mean?");

    await expect(task.result()).rejects.toThrow("failed to parse JSON value");

    const lines = traceLines(
      (await endedTrace(task.id))!,
      await store.events(task.id),
    );

    expect(lines).toContainEqual(
      expect.stringMatching(
        /director step 0 failed: .*Invalid body: failed to parse JSON value \| status 400 \| https:\/\/api\.example\.com\/v1\/responses \| request req_123$/,
      ),
    );

    expect(lines).toContainEqual(
      expect.stringMatching(/^Error: .*failed to parse JSON value/),
    );
  });

  it("restores the earlier task's conversation for a follow-up from the same person", async () => {
    const { propose, restored } = await start(
      scriptedModel([textStep("Hello"), textStep("Goodbye")]),
    );

    const first = await propose("Greet me", {
      input: { login: { username: "ada", password: "hunter2" } },
    });

    await first.result();
    await endedTrace(first.id);

    const second = await propose("Now say goodbye", { follows: first.id });

    await second.result();

    expect(restored[0]).toBeUndefined();

    expect(restored[1]).toMatchObject({
      taskId: first.id,
      resumed: false,
      steps: 1,
      messages: [{ role: "user", content: "Greet me" }, { role: "assistant" }],
      input: { login: { username: "ada", password: "[private, not stored]" } },
    });

    expect(JSON.stringify(await store.trace(first.id))).not.toContain(
      "hunter2",
    );
  });

  it("restores nothing when the earlier task was someone else's", async () => {
    const { propose, restored } = await start(
      scriptedModel([textStep("Hello"), textStep("Goodbye")]),
    );

    const first = await propose("Greet me");

    await first.result();
    await endedTrace(first.id);

    await database.connection
      .collection("traces")
      .updateOne(
        { _id: first.id as never },
        { $set: { principal: "mallory" } },
      );

    const second = await propose("Now say goodbye", { follows: first.id });

    await second.result();

    expect(restored[1]).toBeUndefined();
  });

  it("leaves a task untraced while the database is disconnected", async () => {
    const offline = new MongoTraceStore({} as never);

    vi.spyOn(offline, "isConnected").mockReturnValue(false);

    const open = vi.spyOn(offline, "open");

    const { propose, restored } = await start(
      scriptedModel([textStep("Hello")]),
      offline,
    );

    const task = await propose("Greet me");

    expect(await task.result()).toMatchObject([{ text: "Hello" }]);
    expect(open).not.toHaveBeenCalled();
    expect(restored).toEqual([undefined]);
  });

  it("completes the task when its trace can't be written", async () => {
    const broken = new MongoTraceStore({} as never);

    vi.spyOn(broken, "isConnected").mockReturnValue(true);

    for (const method of ["open", "append", "close", "conversation"] as const) {
      vi.spyOn(broken, method).mockRejectedValue(new Error("down"));
    }

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { propose } = await start(scriptedModel([textStep("Hello")]), broken);

    const task = await propose("Greet me");

    expect(await task.result()).toMatchObject([{ text: "Hello" }]);
    expect(errors).toHaveBeenCalled();
  });
});
