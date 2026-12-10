import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionFetch, TriggerEvent } from "../src/index.js";
import { AgentJamError } from "../src/index.js";
import {
  constructHeaderWebhooks,
  requestProvider,
} from "../src/managedWebhooks.js";

const start = new Date("2026-01-05T08:00:00Z");

const budgetMs = 90_000;

const answerWith = (response: Response) =>
  vi.fn<ConnectionFetch>(async () => response);

const answerInTurn = (...responses: Response[]) => {
  const fetch = vi.fn<ConnectionFetch>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);

  return fetch;
};

const refuseWith = (status: number, headers: Record<string, string> = {}) =>
  vi.fn<ConnectionFetch>(
    async () => new Response("Loading", { status, headers }),
  );

const expectRefusal = (failure: unknown) => {
  expect(failure).toBeInstanceOf(AgentJamError);
  expect(failure).toHaveProperty(
    "message",
    "Acme answered 503 for /things: Loading",
  );
};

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
    const fetch = answerWith(new Response("Forbidden", { status: 403 }));

    await expect(requestProvider(fetch, "Acme", "/things")).rejects.toThrow(
      "Acme answered 403 for /things: Forbidden",
    );
  });
});

describe("provider request retries", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: start });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { method: "GET", status: 503 },
    { method: "GET", status: 502 },
    { method: "PUT", status: 504 },
    { method: "DELETE", status: 429 },
    { method: "POST", status: 503 },
    { method: "POST", status: 429 },
  ])("retries a $method answered $status", async ({ method, status }) => {
    const fetch = answerInTurn(
      new Response("Loading", { status }),
      Response.json({ id: "1" }),
    );

    const request = requestProvider(fetch, "Acme", "/things", { method });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(request).resolves.toEqual({ id: "1" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { method: "GET", status: 500 },
    { method: "POST", status: 502 },
    { method: "POST", status: 504 },
  ])("doesn't retry a $method answered $status", async ({ method, status }) => {
    const fetch = answerInTurn(
      new Response("Broken", { status }),
      Response.json({ id: "1" }),
    );

    await expect(
      requestProvider(fetch, "Acme", "/things", { method }),
    ).rejects.toThrow(`Acme answered ${status} for /things: Broken`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { case: "seconds", retryAfter: "30" },
    {
      case: "an HTTP date",
      retryAfter: new Date(start.getTime() + 30_000).toUTCString(),
    },
  ])("waits as long as a Retry-After in $case asks", async ({ retryAfter }) => {
    const fetch = answerInTurn(
      new Response("Slow down", {
        status: 429,
        headers: { "retry-after": retryAfter },
      }),
      Response.json({}),
    );

    const request = requestProvider(fetch, "Acme", "/things");
    await vi.advanceTimersByTimeAsync(29_000);

    expect(fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);

    await expect(request).resolves.toEqual({});
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("gives up with the provider's answer once refusals outlast its budget", async () => {
    const fetch = refuseWith(503);

    const failure = requestProvider(fetch, "Acme", "/things").catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(budgetMs);

    expectRefusal(await failure);
    expect(fetch.mock.calls.length).toBeGreaterThan(2);
  });

  it("waits no longer than its budget for a Retry-After", async () => {
    const fetch = refuseWith(503, { "retry-after": "3600" });

    const failure = requestProvider(fetch, "Acme", "/things").catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(budgetMs);

    expectRefusal(await failure);
    expect(fetch).toHaveBeenCalledTimes(2);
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
