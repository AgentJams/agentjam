import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccountRevocation,
  CredentialSource,
  EventSource,
  OutgoingTask,
  SourceEvent,
  SourceRequest,
  Trigger,
} from "../src/index.js";
import { AgentJamError, MemoryRelay, readSourceRequest } from "../src/index.js";
import { drain, launch } from "./helpers.js";

const answer = { status: 200, body: "ok" };

const settle = () => vi.advanceTimersByTimeAsync(0);

const newEmail: SourceEvent = {
  type: "event",
  eventKeys: ["mail:inbox@acme.com"],
  event: { id: "m1", summary: "New email", data: { messageId: "m1" } },
};

const uninstalled: SourceEvent = {
  type: "revoked",
  provider: "mail",
  id: "acme",
  subject: "U1",
  reason: "The workspace uninstalled the app",
};

const mailbox: Trigger = {
  description: "Fires for each new email",
  config: { type: "object", properties: {} },
  onScheduleActive: () => ({ eventKeys: ["mail:inbox@acme.com"] }),
};

/** An event source that answers every request with `answer` and the given events, recording what it received. */
const fakeSource = (events: SourceEvent[]) => {
  const received: SourceRequest[] = [];
  const source: EventSource = {
    receive: async (request) => {
      received.push(request);
      return { response: answer, events };
    },
  };

  return { source, received };
};

/** A mail connection whose human is always connected, recording the accounts it revokes. */
const mailConnection = () => {
  const revokeAccount = vi.fn<(revocation: AccountRevocation) => Promise<void>>(
    async () => {},
  );
  const connection: CredentialSource = {
    provider: "mail",
    scopes: ["read"],
    authorize: async () => undefined,
    token: async () => "mail-token",
    revokeAccount,
    release: async () => {},
    watch: () => () => {},
  };

  return { connection, revokeAccount };
};

/** Connects an "inbox" executor whose skill has the mailbox trigger and `connections`, and an "alice" to schedule it. */
const setup = async (connections: CredentialSource[] = []) => {
  const errors: unknown[] = [];
  const relay = new MemoryRelay();
  const executor = await launch({
    name: "inbox",
    network: relay,
    skills: [
      {
        name: "triage",
        description: "Triages email",
        triggers: { "new-email": mailbox },
        connections,
      },
    ],
    onTask: (task) => `Triaged ${task.event?.id}`,
    onError: (error) => errors.push(error),
  });
  const requester = await launch({ name: "alice", network: relay });

  return { executor, requester, errors };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("receiving events", () => {
  it("dispatches each event the source reads and answers with its response", async () => {
    const { executor, requester } = await setup();
    const { source, received } = fakeSource([newEmail]);
    const request = new Request("https://inbox.example.com/events", {
      method: "POST",
      body: "{}",
    });

    const schedule = await requester.schedule("inbox", "Triage my email", {
      skill: "triage",
      trigger: { name: "new-email", config: {} },
    });
    const runs: OutgoingTask[] = [];
    void drain(schedule.runs(), runs);
    await settle();
    const response = await executor.receiveEvents(source, request);
    await settle();

    expect(response).toBe(answer);
    expect(received).toEqual([request]);
    expect(runs.map(({ event }) => event)).toEqual([
      { id: "m1", summary: "New email" },
    ]);
  });

  it("ends the grants of an account the provider revoked through its connections", async () => {
    const { connection, revokeAccount } = mailConnection();
    const { executor, errors } = await setup([connection]);

    await executor.receiveEvents(fakeSource([uninstalled]).source, {
      headers: {},
      body: "{}",
    });

    expect(revokeAccount).toHaveBeenCalledWith({
      id: "acme",
      subject: "U1",
      reason: "The workspace uninstalled the app",
    });
    expect(errors).toEqual([]);
  });

  it("answers the provider even when an event fails, reporting the failure", async () => {
    const failure = new Error("The relay is down");
    const { connection, revokeAccount } = mailConnection();
    const { executor, errors } = await setup([connection]);
    vi.spyOn(executor, "dispatch").mockRejectedValue(failure);

    const response = await executor.receiveEvents(
      fakeSource([newEmail, uninstalled]).source,
      { headers: {}, body: "{}" },
    );

    expect(response).toBe(answer);
    expect(errors).toEqual([failure]);
    expect(revokeAccount).toHaveBeenCalledOnce();
  });

  it("reports a revoked account no connection can end", async () => {
    const { executor, errors } = await setup();

    await executor.receiveEvents(fakeSource([uninstalled]).source, {
      headers: {},
      body: "{}",
    });

    expect(errors).toEqual([expect.any(AgentJamError)]);
    expect(String(errors[0])).toContain(
      "no mail connection can revoke accounts",
    );
  });
});

describe("readSourceRequest", () => {
  it("reads a web request's headers and raw body", async () => {
    const request = new Request("https://inbox.example.com/events", {
      method: "POST",
      headers: { "X-Signature": "v0=abc" },
      body: '{"type":"event"}',
    });

    const { headers, body } = await readSourceRequest(request);

    expect(headers.get("x-signature")).toBe("v0=abc");
    expect(body).toBe('{"type":"event"}');
  });

  it("reads a framework's headers and raw body, as text or bytes", async () => {
    const { headers, body } = await readSourceRequest({
      headers: {
        "x-signature": "v0=abc",
        "x-forwarded-for": ["10.0.0.1", "10.0.0.2"],
        "x-missing": undefined,
      },
      body: new TextEncoder().encode('{"type":"event"}'),
    });

    expect(headers.get("x-signature")).toBe("v0=abc");
    expect(headers.get("x-forwarded-for")).toBe("10.0.0.1, 10.0.0.2");
    expect(headers.has("x-missing")).toBe(false);
    expect(body).toBe('{"type":"event"}');

    await expect(
      readSourceRequest({ headers: new Headers({ a: "b" }), body: "raw" }),
    ).resolves.toMatchObject({ body: "raw" });
  });
});
