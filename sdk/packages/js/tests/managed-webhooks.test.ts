import { describe, expect, it, vi } from "vitest";
import type { ConnectionFetch, TriggerEvent } from "../src/index.js";
import {
  constructHeaderWebhooks,
  requestProvider,
} from "../src/managedWebhooks.js";

const answerWith = (response: Response) =>
  vi.fn<ConnectionFetch>(async () => response);

describe("provider requests", () => {
  it("sends JSON and reads the JSON answer", async () => {
    const fetch = answerWith(Response.json({ id: "1" }));

    const body = await requestProvider(fetch, "Acme", "/things", {
      method: "POST",
      body: { name: "thing" },
    });

    expect(body).toEqual({ id: "1" });
    expect(fetch).toHaveBeenCalledWith("/things", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: '{"name":"thing"}',
    });
  });

  it.each([
    { case: "what it names doesn't exist", status: 404 },
    { case: "the answer is empty", status: 204 },
  ])("reads nothing when $case", async ({ status }) => {
    const fetch = answerWith(new Response(null, { status }));

    await expect(requestProvider(fetch, "Acme", "/things/1")).resolves.toBe(
      undefined,
    );
  });

  it("explains another error status", async () => {
    const fetch = answerWith(new Response("Slow down", { status: 429 }));

    await expect(requestProvider(fetch, "Acme", "/things")).rejects.toThrow(
      "Acme answered 429 for /things: Slow down",
    );
  });
});

describe("header-verified webhooks", () => {
  it("rejects a request naming no schedule webhook", async () => {
    const read = vi.fn<() => TriggerEvent[]>(() => []);

    const { response } = await constructHeaderWebhooks(
      "acme",
      "secret",
      read,
    ).receive({ headers: { "x-agentjam-secret": "anything" }, body: "{}" });

    expect(response.status).toBe(401);
    expect(read).not.toHaveBeenCalled();
  });
});
