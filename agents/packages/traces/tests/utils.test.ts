import { useMemoryMongo } from "@agentjam/lib-testing";
import { APICallError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import { MAX_STORED_STRING_CHARS } from "../src/constants.js";
import { errorRecord, storable, truncated, withoutKeys } from "../src/utils.js";
import { database, store } from "./fakes.js";

useMemoryMongo(database, { clearAfterEach: true });

describe("storable", () => {
  it("cuts long strings without leaving half a surrogate pair", () => {
    const text = `${"a".repeat(MAX_STORED_STRING_CHARS - 1)}😀 and more`;

    const cut = truncated(text);

    expect(cut.isWellFormed()).toBe(true);
    expect(cut).toContain("more characters]");
  });

  it("mends lone surrogates", () => {
    expect(storable("broken \uD83D here")).toBe("broken \uFFFD here");
  });

  it("replaces media with a note and drops bytes and functions", () => {
    expect(
      storable({
        role: "user",
        content: [
          { type: "text", text: "Look" },
          { type: "image", image: new Uint8Array([1, 2, 3]) },
          { type: "image-data", data: "aGVsbG8=", mediaType: "image/png" },
        ],
        raw: new Uint8Array([1, 2]),
        callback: () => {},
        when: new Date("2026-01-01T00:00:00Z"),
      }),
    ).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Look" },
        { type: "text", text: "[image omitted]" },
        { type: "text", text: "[image-data omitted]" },
      ],
      raw: "[2 bytes omitted]",
      when: "2026-01-01T00:00:00.000Z",
    });
  });

  it("keeps a tool input that only looks like media", () => {
    expect(storable({ type: "image", path: "frame.png" })).toEqual({
      type: "image",
      path: "frame.png",
    });
  });

  it("stores keys MongoDB treats specially", async () => {
    await store.saveConversation("task", "director", {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "call",
              toolName: "write",
              input: { $schema: "x", "a.b": 1 },
            },
          ],
        },
      ],
      steps: 1,
    });

    const conversation = await store.conversation("task", "director");

    expect(conversation?.messages[0]).toMatchObject({
      content: [{ input: { $schema: "x", "a.b": 1 } }],
    });
  });
});

describe("errorRecord", () => {
  it("describes a provider's error with its status, request id and body", () => {
    const error = new APICallError({
      message: "Bad request",
      url: "https://api.example.com",
      requestBodyValues: {},
      statusCode: 400,
      responseHeaders: { "request-id": "req_9" },
      responseBody: "nope",
    });

    expect(errorRecord(error)).toMatchObject({
      name: "AI_APICallError",
      message: "Bad request",
      statusCode: 400,
      requestId: "req_9",
      responseBody: "nope",
      isRetryable: false,
    });
  });

  it("describes the last error a retry gave up on", () => {
    const error = new RetryError({
      message: "Failed after 3 attempts",
      reason: "maxRetriesExceeded",
      errors: [new Error("first"), new Error("last")],
    });

    expect(errorRecord(error).cause?.message).toBe("last");
  });

  it("blanks private keys at any depth, and leaves everything else as it is", () => {
    const when = new Date(0);

    expect(
      withoutKeys(
        {
          login: { username: "ada", password: "hunter2" },
          logins: [{ password: "swordfish" }],
          when,
        },
        new Set(["password"]),
      ),
    ).toEqual({
      login: { username: "ada", password: "[private, not stored]" },
      logins: [{ password: "[private, not stored]" }],
      when,
    });
  });

  it("describes something thrown that isn't an error", () => {
    expect(errorRecord("plain")).toEqual({ message: "plain" });
  });
});
