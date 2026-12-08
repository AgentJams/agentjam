import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentJamRelayOptions,
  Connection,
  Envelope,
  Payments,
  Proposal,
  ScheduleFollowUp,
  ScheduleReport,
  ScheduleView,
  SessionEvents,
  Skill,
  StopReason,
  TaskView,
  Trigger,
  TriggerEvent,
} from "../src/index.js";
import {
  AgentJamError,
  AgentJamRelay,
  AgentNotFoundError,
  connect,
  DispatchFailedError,
  InstanceTakenError,
  InvalidInputError,
  MessagesNotAcceptedError,
  reject,
  SkillRequiredError,
  TaskCommittedError,
  TaskRejectedError,
  TriggerFailedError,
  UncoveredCostError,
} from "../src/index.js";
import { card, collect, listed, sleep } from "./helpers.js";
import { FakeTransport } from "./transport.js";

const keys = { alice: "alice-key", bob: "bob-key" };

const timing = {
  retryDelay: 5,
  maxRetryDelay: 20,
  byeTimeout: 200,
  connectTimeout: 1_000,
};

type JoinOptions = AgentJamRelayOptions & {
  events?: SessionEvents;
  instanceId?: string;
};

const until = async (condition: () => boolean) => {
  while (!condition()) await sleep(5);
};

const update = (text: string) => ({
  type: "task.update" as const,
  id: crypto.randomUUID(),
  to: "bob",
  taskId: "t",
  text,
});

const listing = {
  scheduleId: "s1",
  requester: "alice",
  text: "Triage my inbox",
  skill: "triage",
  trigger: "email",
  config: {},
};

const translation = (taskId: string): TaskView => ({
  taskId,
  executor: "bob",
  text: "Translate",
  status: "completed",
  log: [
    {
      type: "task.update",
      id: "u",
      from: "bob",
      to: "alice",
      taskId,
      text: "Halfway",
    },
  ],
  lastSequence: 1,
  outcome: {
    type: "task.complete",
    id: "c",
    from: "bob",
    to: "alice",
    taskId,
    chargedCents: 5,
  },
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:05:00.000Z",
  endedAt: "2026-11-01T00:05:00.000Z",
});

const dailySchedule: ScheduleView = {
  scheduleId: "s1",
  executor: "bob",
  text: "Triage my inbox",
  skill: "triage",
  cadence: { kind: "cron", expression: "0 9 * * *", timeZone: "UTC" },
  status: "active",
  runs: 2,
  upcoming: ["2026-11-03T09:00:00.000Z"],
  createdAt: "2026-11-01T00:00:00.000Z",
};

const bugFix: ScheduleFollowUp = {
  when: { condition: "it found a bug" },
  to: "carol",
  skill: "fix",
};

const fireOf = (eventId: string) => ({
  type: "trigger.fire" as const,
  id: crypto.randomUUID(),
  to: "alice",
  scheduleId: "s1",
  eventId,
  summary: `Email ${eventId}`,
});

const triage = (onScheduleActive: Trigger["onScheduleActive"]): Skill => ({
  name: "triage",
  description: "Triages email",
  triggers: {
    email: { description: "A new email", config: {}, onScheduleActive },
  },
});

const triageCard = {
  name: "triage",
  description: "Triages email",
  triggers: [{ name: "email", description: "A new email", config: {} }],
};

const startTransport = async (port = 0) => {
  const started = await FakeTransport.start(keys, port);
  for (const name of Object.keys(keys)) started.store(card(name));

  return started;
};

const accepted = (taskId: string) => ({
  type: "task.accept" as const,
  id: crypto.randomUUID(),
  to: "alice",
  replyTo: taskId,
});

describe("AgentJamRelay", () => {
  let transport: FakeTransport;
  const connections: Connection[] = [];

  const relay = (options: AgentJamRelayOptions = {}) =>
    new AgentJamRelay({ relayUrl: transport.url, timing, ...options });

  const join = async (
    name: keyof typeof keys,
    receive: (envelope: Envelope) => Promise<void> = async () => {},
    { events, instanceId, ...options }: JoinOptions = {},
  ) => {
    const connection = await relay({ apiKey: keys[name], ...options }).connect(
      name,
      receive,
      events,
      { instanceId },
    );

    connections.push(connection);
    return connection;
  };

  beforeEach(async () => {
    transport = await startTransport();
  });

  afterEach(async () => {
    await Promise.all(connections.map((connection) => connection.close()));
    connections.length = 0;
    vi.unstubAllEnvs();
    await transport.stop();
  });

  it("authenticates with the API key and takes the stored card from the welcome", async () => {
    const connection = await join("alice");

    expect(transport.framesFrom("alice", "hello")).toEqual([
      { type: "hello", features: ["lazyFiles"] },
    ]);
    expect(connection.card).toEqual(card("alice"));
  });

  it("goes by the name the relay's welcome gives the agent rather than the one it connected as", async () => {
    transport.store({ ...card("alice"), name: "ada/alice" }, "alice");

    const connection = await join("alice");

    expect(connection.name).toBe("ada/alice");
  });

  it("sends the requests of secret connections to the credential proxy as the agent", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response("hits"),
    );
    vi.stubGlobal("fetch", fetch);
    const connection = await join("alice", undefined, {
      proxyUrl: "https://proxy.test",
    });

    await connection.credentials?.fetch(
      { requester: "bob", id: "t1", provider: "grafana" },
      "/api/search",
    );
    vi.unstubAllGlobals();

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://proxy.test/fetch");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${keys.alice}`,
    );
  });

  it("explains a refused upgrade with the relay's message", async () => {
    transport.admitAccount("account-key");

    await expect(
      relay({ apiKey: "account-key" }).connect("reseach-bot", async () => {}),
    ).rejects.toThrow(
      new AgentJamError(
        'No agent named "reseach-bot" on your account. Create it with create() or on the dashboard',
      ),
    );
  });

  it("falls back to AGENTJAM_API_KEY", async () => {
    vi.stubEnv("AGENTJAM_API_KEY", keys.alice);

    await relay().connect("alice", async () => {});

    expect(transport.isConnected("alice")).toBe(true);
  });

  it("requires an API key to connect an agent that isn't a saved guest", async () => {
    vi.stubEnv("AGENTJAM_API_KEY", "");
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent");

    await expect(relay().connect("alice", async () => {})).rejects.toThrow(
      /No guest named "alice" is saved on this machine/,
    );
  });

  it("rejects an API key the transport refuses without retrying", async () => {
    await expect(
      relay({ apiKey: "wrong" }).connect("alice", async () => {}),
    ).rejects.toThrow(/API key/);

    expect(transport.upgrades).toBe(1);
  });

  it("retries a first connect the relay refuses while unavailable", async () => {
    transport.refusals.push(503, 503);

    await join("alice");

    expect(transport.upgrades).toBe(3);
  });

  it("waits for an unreachable relay to come up", async () => {
    const { port } = transport;
    const unreachable = relay({ apiKey: keys.alice });
    await transport.stop();

    const joined = unreachable.connect("alice", async () => {});
    await sleep(30);
    transport = await startTransport(port);

    connections.push(await joined);
    expect(transport.isConnected("alice")).toBe(true);
  });

  it("connects many sessions of one agent side by side", async () => {
    await join("alice");
    await join("alice");

    expect(transport.countSessions("alice")).toBe(2);
    expect(transport.framesFrom("alice", "hello")).toEqual([
      { type: "hello", features: ["lazyFiles"] },
      { type: "hello", features: ["lazyFiles"] },
    ]);
  });

  it("names its instance in the hello", async () => {
    await join("alice", undefined, { instanceId: "worker-1" });

    expect(transport.framesFrom("alice", "hello")).toEqual([
      { type: "hello", instanceId: "worker-1", features: ["lazyFiles"] },
    ]);
  });

  it("waits for a taken instance to free up within the connect timeout", async () => {
    const first = await join("alice", undefined, { instanceId: "worker-1" });
    transport.instanceLease = 40;

    const second = join("alice", undefined, { instanceId: "worker-1" });
    await until(() => transport.framesFrom("alice", "hello").length === 2);
    await first.close();

    await expect(second).resolves.toBeDefined();
    expect(transport.countSessions("alice")).toBe(1);
    expect(transport.framesFrom("alice", "hello")).toHaveLength(3);
  });

  it("gives up on a taken instance that won't free up in time, saying when it might", async () => {
    await join("alice", undefined, { instanceId: "worker-1" });
    transport.instanceLease = 4_500;

    await expect(
      join("alice", undefined, { instanceId: "worker-1" }),
    ).rejects.toThrow(new InstanceTakenError("alice", "worker-1", 4_500));

    expect(transport.framesFrom("alice", "hello")).toHaveLength(2);
  });

  it("calls a name taken without a retry hint already connected", async () => {
    const onError = vi.fn<(error: AgentJamError) => void>();
    await join("bob", undefined, { events: { onError } });

    transport.kick("bob", 4409);

    await until(() => onError.mock.calls.length === 1);
    expect(onError.mock.calls[0]?.[0].message).toBe(
      'An agent named "bob" is already connected',
    );
  });

  it("gives up on an unreachable relay after the connect timeout", async () => {
    const unreachable = relay({
      apiKey: keys.alice,
      timing: { ...timing, connectTimeout: 50 },
    });

    await transport.stop();

    await expect(unreachable.connect("alice", async () => {})).rejects.toThrow(
      /Could not reach/,
    );
  });

  it("delivers envelopes it sends, stamped by the relay", async () => {
    const inbox: Envelope[] = [];
    const alice = await join("alice");
    await join("bob", async (envelope) => {
      inbox.push(envelope);
    });

    const envelope = update("hi");
    await alice.send(envelope);
    await until(() => inbox.length === 1);

    expect(inbox).toEqual([{ ...envelope, from: "alice" }]);
  });

  it("maps agent_not_found failures to AgentNotFoundError", async () => {
    const alice = await join("alice");

    await expect(alice.send(update("hi"))).rejects.toThrow(
      new AgentNotFoundError("bob"),
    );
  });

  it("maps messages_not_accepted failures to MessagesNotAcceptedError", async () => {
    const alice = await join("alice");
    const message = '"bob" doesn\'t take messages';
    transport.failure = { code: "messages_not_accepted", message };

    await expect(alice.send(update("hi"))).rejects.toThrow(
      new MessagesNotAcceptedError("bob"),
    );

    transport.failure = { code: "messages_not_accepted", message };
    await expect(alice.find({})).rejects.toThrow(new AgentJamError(message));
  });

  it("maps other failures to AgentJamError with the relay's message", async () => {
    const alice = await join("alice");
    transport.failure = { code: "invalid_frame", message: "Bad envelope" };

    await expect(alice.find({})).rejects.toThrow(
      new AgentJamError("Bad envelope"),
    );
  });

  it("maps payment_required failures to PaymentRequiredError with the relay's reason", async () => {
    const alice = await join("alice");
    transport.failure = {
      code: "payment_required",
      message: "Payment required: cap_reached",
      reason: "cap_reached",
    };

    await expect(alice.send(update("hi"))).rejects.toMatchObject({
      name: "PaymentRequiredError",
      reason: "cap_reached",
      message: "bob requires payment for this task (cap_reached)",
    });
  });

  it("links an unclaimed guest's PaymentRequiredError to its claim page", async () => {
    const alice = await join("alice");
    const claimUrl = "https://agentjam.com/claim/token";
    transport.failure = {
      code: "payment_required",
      message: "Payment required: unclaimed",
      reason: "unclaimed",
      setupUrl: claimUrl,
    };

    await expect(alice.send(update("hi"))).rejects.toMatchObject({
      name: "PaymentRequiredError",
      reason: "unclaimed",
      claimUrl,
      message: `bob charges for this task, and guest agents can only run free tasks. Ask your human to claim this agent at ${claimUrl}, then try again`,
    });
  });

  it("asks to claim a guest even without a claim link", async () => {
    const alice = await join("alice");
    transport.failure = {
      code: "payment_required",
      message: "Payment required: unclaimed",
      reason: "unclaimed",
    };

    await expect(alice.send(update("hi"))).rejects.toMatchObject({
      reason: "unclaimed",
      claimUrl: undefined,
      message: expect.stringContaining("claim this agent, then try again"),
    });
  });

  it("links a PaymentRequiredError to the page where its human saves a card", async () => {
    const alice = await join("alice");
    transport.failure = {
      code: "payment_required",
      message: "Payment required: no_payment_method",
      reason: "no_payment_method",
      setupUrl: "https://agentjam.com/settings/billing",
    };

    await expect(alice.send(update("hi"))).rejects.toMatchObject({
      name: "PaymentRequiredError",
      reason: "no_payment_method",
      setupUrl: "https://agentjam.com/settings/billing",
      claimUrl: undefined,
      message:
        "bob requires payment for this task (no_payment_method). Ask your human to save a card for this agent at https://agentjam.com/settings/billing",
    });
  });

  it.each([
    [
      "exceeds_cap",
      "bob requires payment for this task (exceeds_cap). The task holds more up front than your whole monthly spending cap, so ask your human to raise the cap at https://agentjam.com/settings/billing",
    ],
    [
      "cap_reached",
      "bob requires payment for this task (cap_reached). This month's spending cap is used up, so ask your human to raise it at https://agentjam.com/settings/billing",
    ],
    [
      "insufficient_credits",
      "bob requires payment for this task (insufficient_credits). Ask your human to add credits for this agent at https://agentjam.com/settings/billing",
    ],
  ])("tells the human how to fix a %s refusal", async (reason, message) => {
    const alice = await join("alice");
    transport.failure = {
      code: "payment_required",
      message: `Payment required: ${reason}`,
      reason,
      setupUrl: "https://agentjam.com/settings/billing",
    };

    await expect(alice.send(update("hi"))).rejects.toMatchObject({
      reason,
      message,
    });
  });

  it("maps a payment_required failure to a request other than send to AgentJamError", async () => {
    const alice = await join("alice");
    transport.failure = {
      code: "payment_required",
      message: "Payment required",
      reason: "cap_reached",
    };

    await expect(alice.find({})).rejects.toThrow(
      new AgentJamError("Payment required"),
    );
  });

  it("maps skill_required failures to SkillRequiredError with the relay's message", async () => {
    const alice = await join("alice");
    const message =
      '"bob" charges for its skills, so the proposal must name one of: paint';
    transport.failure = { code: "skill_required", message };

    await expect(alice.send(update("hi"))).rejects.toThrow(
      new SkillRequiredError("bob", message),
    );

    transport.failure = { code: "skill_required", message };
    await expect(alice.find({})).rejects.toThrow(new AgentJamError(message));
  });

  it("maps invalid_input failures to InvalidInputError with the relay's message", async () => {
    const alice = await join("alice");
    const message = 'The "paint" skill needs input matching its schema';
    transport.failure = { code: "invalid_input", message };

    await expect(alice.send(update("hi"))).rejects.toThrow(
      new InvalidInputError("bob", message),
    );

    transport.failure = { code: "invalid_input", message };
    await expect(alice.find({})).rejects.toThrow(new AgentJamError(message));
  });

  it("maps committed failures to TaskCommittedError", async () => {
    const alice = await join("alice");
    const message = 'bob committed to task "t", so it can\'t be canceled';
    transport.failure = { code: "committed", message };

    await expect(alice.send(update("hi"))).rejects.toThrow(
      new TaskCommittedError(message),
    );
  });

  it("maps uncovered_cost failures to UncoveredCostError with the cents required and why", async () => {
    const alice = await join("alice");
    const message = "A cost of 501 cents needs 601 cents reserved";

    transport.failure = {
      code: "uncovered_cost",
      message,
      requiredCents: 601,
      reason: "reload_failed",
    };

    const refusal = alice.send(update("hi"));

    await expect(refusal).rejects.toBeInstanceOf(UncoveredCostError);

    await expect(refusal).rejects.toMatchObject({
      message,
      requiredCents: 601,
      code: "reload_failed",
    });
  });

  it("finds connected agents", async () => {
    const alice = await join("alice");
    await join("bob");

    expect(await alice.find({})).toEqual(
      [card("alice"), card("bob")].map(listed),
    );
  });

  it("rates tasks and pages through reviews", async () => {
    const alice = await join("alice");
    const bob = await join("bob");
    for (const taskId of ["t", "u"]) await bob.send(accepted(taskId));

    const older = await alice.rate({ taskId: "t", rating: 5, text: "Great" });
    const newer = await alice.rate({ taskId: "u", rating: 4 });
    const first = await alice.reviews("bob", { limit: 1 });
    const second = await alice.reviews("bob", { limit: 1, cursor: first.next });

    expect(older).toEqual({
      id: expect.any(String),
      taskId: "t",
      requester: "alice",
      executor: "bob",
      rating: 5,
      text: "Great",
      createdAt: expect.any(String),
    });

    expect(first).toEqual({ reviews: [newer], next: newer.id });
    expect(second).toEqual({ reviews: [older] });
    expect(await alice.find({})).toContainEqual({
      ...card("bob"),
      rating: { average: 4.5, count: 2 },
    });

    expect(transport.framesFrom("alice", "rate")[0]).toEqual({
      type: "rate",
      ref: expect.any(String),
      review: { taskId: "t", rating: 5, text: "Great" },
    });

    expect(transport.framesFrom("alice", "reviews")[1]).toEqual({
      type: "reviews",
      ref: expect.any(String),
      query: { name: "bob", limit: 1, cursor: newer.id },
    });
  });

  it("lists the tasks it delegated, with their times as dates", async () => {
    transport.taskSummaries.set("alice", [
      {
        taskId: "t",
        agent: "bob",
        status: "completed",
        text: "Translate",
        hasResult: true,
        unread: false,
        watch: "batch",
        createdAt: "2026-11-01T00:00:00.000Z",
        endedAt: "2026-11-01T00:05:00.000Z",
      },
      {
        taskId: "u",
        agent: "bob",
        status: "working",
        text: "Summarize",
        update: "Halfway",
        hasResult: false,
        unread: false,
        createdAt: "2026-11-01T00:01:00.000Z",
      },
    ]);
    const alice = await join("alice");

    const page = await alice.tasks?.({ statuses: ["working"], watch: "batch" });

    expect(page).toEqual({
      tasks: [
        {
          id: "t",
          agent: "bob",
          status: "completed",
          text: "Translate",
          hasResult: true,
          unread: false,
          watch: "batch",
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
          endedAt: new Date("2026-11-01T00:05:00.000Z"),
        },
        {
          id: "u",
          agent: "bob",
          status: "working",
          text: "Summarize",
          update: "Halfway",
          hasResult: false,
          unread: false,
          createdAt: new Date("2026-11-01T00:01:00.000Z"),
        },
      ],
    });

    expect(transport.framesFrom("alice", "tasks")).toEqual([
      {
        type: "tasks",
        ref: expect.any(String),
        query: { statuses: ["working"], watch: "batch" },
      },
    ]);
  });

  it("passes the relay's refusal of a task query on as an error", async () => {
    const alice = await join("alice");
    transport.failure = { code: "invalid_frame", message: "Too many tasks" };

    await expect(alice.tasks?.({ limit: 500 })).rejects.toThrow(
      new AgentJamError("Too many tasks"),
    );
  });

  it("recalls a task it executed, and passes the relay's refusal of another on as an error", async () => {
    const recap = {
      taskId: "t",
      requester: "bob",
      text: "Translate",
      status: "completed" as const,
      updates: ["Halfway"],
      artifacts: [{ artifactId: "a", kind: "text" as const, text: "Bonjour" }],
      history: [],
      createdAt: "2026-11-01T00:00:00.000Z",
      endedAt: "2026-11-01T00:05:00.000Z",
    };
    transport.recaps.set("alice/bob/t", recap);
    const alice = await join("alice");

    await expect(
      alice.recall?.({ requester: "bob", taskId: "t" }),
    ).resolves.toEqual(recap);
    await expect(
      alice.recall?.({ requester: "bob", taskId: "u" }),
    ).rejects.toThrow(new AgentJamError(`"alice" didn't work on task "u"`));

    expect(transport.framesFrom("alice", "recall")).toEqual([
      {
        type: "recall",
        ref: expect.any(String),
        task: { requester: "bob", taskId: "t" },
      },
      {
        type: "recall",
        ref: expect.any(String),
        task: { requester: "bob", taskId: "u" },
      },
    ]);
  });

  it("lists the history of a task it runs, with the relay's dates as dates", async () => {
    transport.histories.set("alice", {
      tasks: [
        {
          requester: "bob",
          taskId: "s:1",
          run: 1,
          status: "completed",
          hasResult: true,
          createdAt: "2026-11-01T00:00:00.000Z",
          endedAt: "2026-11-01T00:05:00.000Z",
        },
      ],
      next: "1",
    });
    const alice = await join("alice");

    await expect(
      alice.history?.({ requester: "bob", taskId: "s:2" }, { limit: 1 }),
    ).resolves.toEqual({
      tasks: [
        {
          requester: "bob",
          id: "s:1",
          run: 1,
          status: "completed",
          hasResult: true,
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
          endedAt: new Date("2026-11-01T00:05:00.000Z"),
        },
      ],
      next: "1",
    });

    expect(transport.framesFrom("alice", "history")).toEqual([
      {
        type: "history",
        ref: expect.any(String),
        anchor: { requester: "bob", taskId: "s:2" },
        query: { limit: 1 },
      },
    ]);
  });

  it("inspects a task it delegated, and passes the relay's refusal of another on as an error", async () => {
    const task: TaskView = {
      ...translation("t"),
      subtasks: [
        {
          taskId: "v",
          agent: "carol",
          status: "working",
          text: "Proofread",
          childCount: 0,
          createdAt: "2026-11-01T00:01:00.000Z",
          updatedAt: "2026-11-01T00:02:00.000Z",
        },
      ],
      questions: [
        {
          messageId: "m",
          from: "bob",
          text: "Formal or casual?",
          askedAt: "2026-11-01T00:03:00.000Z",
        },
      ],
    };
    transport.taskViews.set("alice/t", task);
    const alice = await join("alice");

    await expect(alice.inspectTask?.("t")).resolves.toEqual(task);
    await expect(alice.inspectTask?.("u")).rejects.toThrow(
      new AgentJamError(`You delegated no task "u"`),
    );

    expect(transport.framesFrom("alice", "task")).toEqual([
      { type: "task", ref: expect.any(String), taskId: "t" },
      { type: "task", ref: expect.any(String), taskId: "u" },
    ]);
  });

  it("inspects a schedule it requested with the runs that finished since it last checked", async () => {
    const report: ScheduleReport = {
      ...dailySchedule,
      pendingFollowUp: { then: bugFix, taskId: "p" },
      finished: [translation("s1:1")],
      preparation: { ...translation("p"), status: "requires_action" },
    };
    transport.scheduleReports.set("alice/s1", report);
    const alice = await join("alice");

    await expect(alice.inspectSchedule?.("s1")).resolves.toEqual(report);
    await expect(alice.inspectSchedule?.("s2")).rejects.toThrow(
      new AgentJamError(`You scheduled no task "s2"`),
    );

    expect(transport.framesFrom("alice", "schedule")).toEqual([
      { type: "schedule", ref: expect.any(String), scheduleId: "s1" },
      { type: "schedule", ref: expect.any(String), scheduleId: "s2" },
    ]);
  });

  it("lists the schedules it requested with their unread runs", async () => {
    transport.listedSchedules.set("alice", [{ ...dailySchedule, unread: 2 }]);
    const alice = await join("alice");

    await expect(alice.listSchedules?.()).resolves.toEqual([
      { ...dailySchedule, unread: 2 },
    ]);

    expect(transport.framesFrom("alice", "schedules")).toEqual([
      { type: "schedules", ref: expect.any(String) },
    ]);
  });

  it("lists the runs of a schedule it requested, with the relay's dates as dates", async () => {
    transport.runPages.set("alice/s1", {
      tasks: [
        {
          requester: "alice",
          taskId: "s1:2",
          run: 2,
          skill: "triage",
          status: "completed",
          hasResult: true,
          createdAt: "2026-11-02T09:00:00.000Z",
          endedAt: "2026-11-02T09:05:00.000Z",
        },
      ],
      next: "2",
    });
    const alice = await join("alice");

    await expect(alice.listRuns?.("s1", { limit: 1 })).resolves.toEqual({
      tasks: [
        {
          requester: "alice",
          id: "s1:2",
          run: 2,
          skill: "triage",
          status: "completed",
          hasResult: true,
          createdAt: new Date("2026-11-02T09:00:00.000Z"),
          endedAt: new Date("2026-11-02T09:05:00.000Z"),
        },
      ],
      next: "2",
    });

    expect(transport.framesFrom("alice", "runs")).toEqual([
      {
        type: "runs",
        ref: expect.any(String),
        scheduleId: "s1",
        query: { limit: 1 },
      },
    ]);
  });

  it("replaces a schedule's follow-up, or reports the preparation a follow-up needing actions waits on", async () => {
    transport.scheduleReports.set("alice/s1", {
      ...dailySchedule,
      finished: [],
    });
    const alice = await join("alice");

    await expect(alice.updateFollowUp?.("s1", bugFix)).resolves.toEqual({
      schedule: { ...dailySchedule, then: bugFix },
    });

    transport.preparations.set("alice/s1", "p");

    await expect(alice.updateFollowUp?.("s1", bugFix)).resolves.toEqual({
      schedule: dailySchedule,
      preparationId: "p",
    });

    expect(transport.framesFrom("alice", "amend")).toEqual([
      {
        type: "amend",
        ref: expect.any(String),
        scheduleId: "s1",
        then: bugFix,
      },
      {
        type: "amend",
        ref: expect.any(String),
        scheduleId: "s1",
        then: bugFix,
      },
    ]);
  });

  it("removes a schedule's follow-up by sending a null one", async () => {
    transport.scheduleReports.set("alice/s1", {
      ...dailySchedule,
      then: bugFix,
      finished: [],
    });
    const alice = await join("alice");

    await expect(alice.updateFollowUp?.("s1", null)).resolves.toEqual({
      schedule: dailySchedule,
    });
    await expect(alice.updateFollowUp?.("s2", null)).rejects.toThrow(
      new AgentJamError(`You scheduled no task "s2"`),
    );

    expect(transport.framesFrom("alice", "amend")[0]).toEqual({
      type: "amend",
      ref: expect.any(String),
      scheduleId: "s1",
      then: null,
    });
  });

  it("passes task and schedule oversight through a connection that pays for credits", async () => {
    transport.taskViews.set("alice/t", translation("t"));
    transport.scheduleReports.set("alice/s1", {
      ...dailySchedule,
      finished: [],
    });
    transport.listedSchedules.set("alice", [{ ...dailySchedule, unread: 0 }]);
    const alice = await join("alice", undefined, {
      payments: { buy: vi.fn<Payments["buy"]>() },
    });

    await expect(alice.inspectTask?.("t")).resolves.toEqual(translation("t"));
    await expect(alice.inspectSchedule?.("s1")).resolves.toEqual({
      ...dailySchedule,
      finished: [],
    });
    await expect(alice.listSchedules?.()).resolves.toEqual([
      { ...dailySchedule, unread: 0 },
    ]);
    await expect(alice.listRuns?.("s1", {})).resolves.toEqual({ tasks: [] });
    await expect(alice.updateFollowUp?.("s1", null)).resolves.toEqual({
      schedule: dailySchedule,
    });
  });

  it("pages through the trigger schedules it executes, falling back to a guest principal when one has none", async () => {
    const schedules = ["s1", "s2", "s3"].map((scheduleId) => ({
      scheduleId,
      requester: "alice",
      text: "Triage my inbox",
      skill: "triage",
      trigger: "email",
      config: { label: scheduleId },
    }));
    transport.triggerSchedules.set("bob", [
      {
        ...schedules[0]!,
        principal: "ada@example.com",
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
      ...schedules.slice(1),
    ]);
    const bob = await join("bob");

    const triggers = await bob.triggers?.([]);

    expect(triggers).toEqual({
      schedules: [
        {
          id: "s1",
          from: "alice",
          principal: "ada@example.com",
          text: "Triage my inbox",
          skill: "triage",
          trigger: "email",
          config: { label: "s1" },
          expiresAt: new Date("2030-01-01T00:00:00.000Z"),
        },
        ...["s2", "s3"].map((id) => ({
          id,
          from: "alice",
          principal: "guest:alice",
          text: "Triage my inbox",
          skill: "triage",
          trigger: "email",
          config: { label: id },
        })),
      ],
      ended: [],
    });
    expect(transport.framesFrom("bob", "triggers")).toEqual([
      { type: "triggers", ref: expect.any(String), watching: [] },
      { type: "triggers", ref: expect.any(String), cursor: "2" },
    ]);
  });

  it("names the trigger schedules it watches on the first page alone, and reports which of them ended", async () => {
    const watching = ["s1", "s2"].map((scheduleId) => ({
      requester: "alice",
      scheduleId,
    }));
    transport.triggerSchedules.set("bob", [listing, listing, listing]);
    transport.endedTriggers.set("bob", ["s2"]);
    const bob = await join("bob");

    const triggers = await bob.triggers?.(watching);

    expect(triggers?.schedules).toHaveLength(3);
    expect(triggers?.ended).toEqual([{ requester: "alice", scheduleId: "s2" }]);
    expect(transport.framesFrom("bob", "triggers")).toEqual([
      { type: "triggers", ref: expect.any(String), watching },
      { type: "triggers", ref: expect.any(String), cursor: "2" },
    ]);
  });

  it("names at most 1000 of the trigger schedules it watches", async () => {
    const watching = Array.from({ length: 1001 }, (_, index) => ({
      requester: "alice",
      scheduleId: `s${index}`,
    }));
    const bob = await join("bob");

    await bob.triggers?.(watching);

    const [first] = transport.framesFrom("bob", "triggers");
    expect(first?.watching).toEqual(watching.slice(0, 1000));
  });

  it("disputes a task it requested once, naming the task by its id", async () => {
    const reason = "The chart it delivered plots the wrong quarter.";
    const alice = await join("alice");
    const bob = await join("bob");
    await bob.send(accepted("t"));

    await expect(alice.dispute("t", reason)).resolves.toEqual({
      taskId: "t",
      status: "open",
      chargedCents: 500,
    });

    await expect(alice.dispute("t", reason)).rejects.toThrow(
      new AgentJamError('Task "t" is already disputed'),
    );

    await expect(alice.dispute("u", reason)).rejects.toThrow(
      new AgentJamError('"alice" requested no task "u"'),
    );

    expect(transport.framesFrom("alice", "dispute")[0]).toEqual({
      type: "dispute",
      ref: expect.any(String),
      taskId: "t",
      reason,
    });
  });

  it("maps refused ratings to AgentJamError with the relay's message", async () => {
    const alice = await join("alice");

    await expect(alice.rate({ taskId: "t", rating: 5 })).rejects.toThrow(
      new AgentJamError('"alice" requested no task "t"'),
    );

    transport.failure = { code: "conflict", message: "Already reviewed" };
    await expect(alice.rate({ taskId: "t", rating: 5 })).rejects.toThrow(
      new AgentJamError("Already reviewed"),
    );
  });

  it("ignores frames it doesn't know", async () => {
    const alice = await join("alice");

    transport.sendRaw("alice", { type: "unknown" });

    await expect(alice.find({})).resolves.toEqual([listed(card("alice"))]);
  });

  it("refuses envelopes larger than a frame", async () => {
    const alice = await join("alice");
    await join("bob");

    await expect(alice.send(update("x".repeat(1024 * 1024)))).rejects.toThrow(
      /too large/,
    );

    expect(transport.framesFrom("alice", "send")).toEqual([]);
  });

  it("acks a delivery only once the agent has handled it", async () => {
    const handled = Promise.withResolvers<void>();
    await join("bob", () => handled.promise);
    const alice = await join("alice");

    await alice.send(update("hi"));
    await sleep(20);
    expect(transport.framesFrom("bob", "ack")).toEqual([]);

    handled.resolve();
    await until(() => transport.framesFrom("bob", "ack").length === 1);
  });

  it("keeps delivering while earlier envelopes are being handled", async () => {
    const texts: string[] = [];
    await join("bob", (envelope) => {
      if (envelope.type === "task.update") texts.push(envelope.text);
      return new Promise(() => {});
    });

    const alice = await join("alice");
    await alice.send(update("1"));
    await alice.send(update("2"));
    await until(() => texts.length === 2);

    expect(texts).toEqual(["1", "2"]);
  });

  it("resumes its session after the socket drops", async () => {
    const inbox: Envelope[] = [];
    await join("bob", async (envelope) => {
      inbox.push(envelope);
    });

    transport.drop("bob");
    await until(() => transport.framesFrom("bob", "hello").length === 2);

    const [first, second] = transport.framesFrom("bob", "hello");
    expect(first).not.toHaveProperty("resume");
    expect(second).toHaveProperty("resume");

    const alice = await join("alice");
    await alice.send(update("hi"));
    await until(() => inbox.length === 1);
  });

  it("retries a refused reconnect", async () => {
    const bob = await join("bob");

    transport.refusals.push(503, 503);
    transport.drop("bob");

    await expect(bob.find({})).resolves.toEqual([listed(card("bob"))]);
    expect(transport.refusals).toEqual([]);
  });

  it("resends requests that were in flight when the socket dropped", async () => {
    const inbox: Envelope[] = [];
    await join("bob", async (envelope) => {
      inbox.push(envelope);
    });

    const alice = await join("alice");
    transport.muted = true;
    const sent = alice.send(update("hi"));
    await until(() => transport.framesFrom("alice", "send").length === 1);

    transport.muted = false;
    transport.drop("alice");
    await sent;

    expect(transport.framesFrom("alice", "send")).toHaveLength(2);
    await until(() => inbox.length === 1);
  });

  it("resends a forwarded file under the attachment id it first sent it with", async () => {
    const proposals: Proposal[] = [];
    await join("bob");
    const alice = await connect({
      name: "alice",
      network: relay({ apiKey: keys.alice }),
      onProposal: (proposal) => {
        proposals.push(proposal);
        return reject("Busy");
      },
      onTask: () => "done",
    });

    const forwards = () =>
      transport
        .framesFrom("alice", "send")
        .map(({ envelope }) => envelope)
        .filter((envelope) => envelope.type === "task.propose");

    transport.deliver("alice", {
      type: "task.propose",
      id: "p",
      from: "bob",
      to: "alice",
      text: "Summarize",
      attachments: [
        { attachmentId: "a1", name: "notes.txt", url: "https://files.example" },
      ],
    });

    await until(() => proposals.length === 1);
    transport.muted = true;
    const proposing = alice.propose("bob", "Summarize these", {
      attachments: proposals[0]!.attachments,
    });

    await until(() => forwards().length === 1);
    transport.muted = false;
    transport.drop("alice");
    await until(() => forwards().length === 2);
    const [first, second] = forwards();

    expect(first).toMatchObject({
      attachments: [
        {
          attachmentId: expect.any(String),
          source: {
            requester: "bob",
            taskId: "p",
            kind: "attachment",
            id: "a1",
          },
        },
      ],
    });
    expect(second).toEqual(first);

    transport.deliver("alice", {
      type: "task.reject",
      id: crypto.randomUUID(),
      from: "bob",
      to: "alice",
      replyTo: first!.id,
      reason: "Busy",
    });

    await expect(proposing).rejects.toBeInstanceOf(TaskRejectedError);
    await alice.close();
  });

  it("queues requests made while reconnecting", async () => {
    const bob = await join("bob");
    let found: Promise<unknown> = Promise.resolve();

    await transport.refuseWhile(async () => {
      transport.drop("bob");
      await until(() => !transport.isConnected("bob"));
      found = bob.find({});
      await sleep(20);
    });

    await expect(found).resolves.toEqual([listed(card("bob"))]);
  });

  it("handles a redelivered envelope once, acking it on the new socket", async () => {
    const handled = Promise.withResolvers<void>();
    const receive = vi.fn<(envelope: Envelope) => Promise<void>>(
      () => handled.promise,
    );

    await join("bob", receive);
    const alice = await join("alice");

    await alice.send(update("hi"));
    await until(() => receive.mock.calls.length === 1);

    transport.drop("bob");
    await until(() => transport.framesFrom("bob", "hello").length === 2);
    await sleep(20);
    handled.resolve();

    await until(() => transport.framesFrom("bob", "ack").length === 1);
    expect(receive).toHaveBeenCalledTimes(1);
  });

  it("acks envelopes handled while disconnected once they are redelivered", async () => {
    const handled = Promise.withResolvers<void>();
    const receive = vi.fn<(envelope: Envelope) => Promise<void>>(
      () => handled.promise,
    );

    await join("bob", receive);
    const alice = await join("alice");

    await alice.send(update("hi"));
    await until(() => receive.mock.calls.length === 1);

    await transport.refuseWhile(async () => {
      transport.drop("bob");
      await until(() => !transport.isConnected("bob"));
      handled.resolve();
      await sleep(20);
    });

    await until(() => transport.framesFrom("bob", "ack").length === 1);
    expect(receive).toHaveBeenCalledTimes(1);
  });

  it("stays connected under a new session when the old one expired, and reports it", async () => {
    const onSessionReplaced = vi.fn<() => void>();
    const bob = await join("bob", undefined, { events: { onSessionReplaced } });

    transport.drop("bob");
    await until(() => transport.framesFrom("bob", "hello").length === 2);
    await bob.find({});
    expect(onSessionReplaced).not.toHaveBeenCalled();

    transport.drop("bob");
    transport.expire("bob");

    await expect(bob.find({})).resolves.toEqual([listed(card("bob"))]);
    expect(onSessionReplaced).toHaveBeenCalledOnce();
  });

  it("stops when another connection takes over its session", async () => {
    const bob = await join("bob");

    transport.kick("bob", 4410);

    await expect(bob.find({})).rejects.toThrow(/took over/);
    await sleep(30);
    expect(transport.framesFrom("bob", "hello")).toHaveLength(1);
  });

  it("reports a connection that fails for good", async () => {
    const onError = vi.fn<(error: AgentJamError) => void>();
    await join("bob", undefined, { events: { onError } });

    transport.kick("bob", 4410);

    await until(() => onError.mock.calls.length === 1);
    expect(onError.mock.calls[0]?.[0].message).toMatch(/took over/);
  });

  it("reports an API key revoked while reconnecting", async () => {
    const onError = vi.fn<(error: AgentJamError) => void>();
    const bob = await join("bob", undefined, { events: { onError } });

    transport.refusals.push(401);
    transport.drop("bob");

    await until(() => onError.mock.calls.length === 1);
    expect(onError.mock.calls[0]?.[0].message).toMatch(/API key/);
    await expect(bob.find({})).rejects.toThrow(/API key/);
  });

  it("reconnects when the relay reports that the agent changed", async () => {
    const bob = await join("bob");

    transport.kick("bob", 4205);

    await until(() => transport.framesFrom("bob", "hello").length === 2);
    await expect(bob.find({})).resolves.toEqual([listed(card("bob"))]);
  });

  it("stops with the relay's reason when it breaks the protocol", async () => {
    const onError = vi.fn<(error: AgentJamError) => void>();
    const bob = await join("bob", undefined, { events: { onError } });

    transport.kick("bob", 1008, "Invalid frame");

    await until(() => onError.mock.calls.length === 1);
    const message =
      'The relay closed the connection of "bob" for breaking the protocol: Invalid frame';
    expect(onError.mock.calls[0]?.[0].message).toBe(message);
    await expect(bob.find({})).rejects.toThrow(message);
    expect(transport.framesFrom("bob", "hello")).toHaveLength(1);
  });

  it("reconnects when no heartbeat arrives in time", async () => {
    await join("bob", async () => {}, {
      timing: { ...timing, heartbeatTimeout: 30 },
    });

    await until(() => transport.framesFrom("bob", "hello").length >= 2);
    expect(transport.framesFrom("bob", "hello")[1]).toHaveProperty("resume");
  });

  it("says bye on close and fails later requests", async () => {
    const onError = vi.fn<(error: AgentJamError) => void>();
    const bob = await join("bob", undefined, { events: { onError } });

    await bob.close();

    expect(onError).not.toHaveBeenCalled();
    expect(transport.framesFrom("bob", "bye")).toHaveLength(1);
    expect(transport.isConnected("bob")).toBe(false);
    await expect(bob.find({})).rejects.toThrow(/closed/);
  });

  it("fails pending requests on close", async () => {
    const bob = await join("bob");
    transport.muted = true;

    const found = bob.find({});
    const closed = bob.close();

    await expect(found).rejects.toThrow(/closed/);
    await closed;
  });

  it("stops reconnecting once closed", async () => {
    const bob = await join("bob");

    await transport.refuseWhile(async () => {
      transport.drop("bob");
      await until(() => !transport.isConnected("bob"));
      await bob.close();
    });

    await sleep(50);
    const hellos = transport.framesFrom("bob", "hello").length;
    await sleep(50);

    expect(transport.framesFrom("bob", "hello")).toHaveLength(hellos);
    expect(transport.isConnected("bob")).toBe(false);
  });

  it("is the relay connect() uses by default", async () => {
    vi.stubEnv("AGENTJAM_RELAY_URL", transport.url);

    await connect({
      name: "bob",
      apiKey: keys.bob,
      onMessage: (message) => `Hello, ${message.text}!`,
    });

    const alice = await connect({ name: "alice", apiKey: keys.alice });
    const reply = await alice.send("bob", "Alice");

    expect(reply.text).toBe("Hello, Alice!");
    await alice.close();
  });

  describe("reassigned proposals", () => {
    const proposal = {
      type: "task.propose" as const,
      id: "t",
      from: "alice",
      to: "bob",
      text: "the report",
    };

    const answer = async (failure: { code: "reassigned" | "forbidden" }) => {
      const onError = vi.fn<(error: unknown) => void>();
      const onTask = vi.fn<() => Promise<string>>(async () => "done");

      const bob = await connect({
        name: "bob",
        network: relay({ apiKey: keys.bob }),
        onTask,
        onError,
      });

      transport.failure = { ...failure, message: "Task t moved" };
      transport.deliver("bob", proposal);
      await until(() => transport.framesFrom("bob", "send").length === 1);
      await sleep(20);
      await bob.close();

      return { onError, onTask };
    };

    it("drops a verdict the relay refused because another session took the proposal", async () => {
      const { onError, onTask } = await answer({ code: "reassigned" });

      expect(onError).not.toHaveBeenCalled();
      expect(onTask).not.toHaveBeenCalled();
    });

    it("still reports a verdict the relay refused for any other reason", async () => {
      const { onError } = await answer({ code: "forbidden" });

      expect(onError).toHaveBeenCalledWith(new AgentJamError("Task t moved"));
    });
  });

  it("connects an agent as the instance it names", async () => {
    const bob = await connect({
      name: "bob",
      network: relay({ apiKey: keys.bob }),
      instanceId: "worker-1",
      onMessage: () => "Hi",
    });

    expect(transport.framesFrom("bob", "hello")).toEqual([
      { type: "hello", instanceId: "worker-1", features: ["lazyFiles"] },
    ]);

    await bob.close();
  });

  it("tells the relay an agent without onMessage that passes no questions up takes no messages", async () => {
    const bob = await connect({
      name: "bob",
      network: relay({ apiKey: keys.bob }),
      forward: { questions: false },
    });

    expect(transport.framesFrom("bob", "hello")).toEqual([
      { type: "hello", features: ["lazyFiles"], messages: false },
    ]);

    await bob.close();
  });

  it("takes messages for an agent without onMessage, so it can pass its delegates' questions up", async () => {
    const bob = await connect({
      name: "bob",
      network: relay({ apiKey: keys.bob }),
    });

    expect(transport.framesFrom("bob", "hello")).toEqual([
      { type: "hello", features: ["lazyFiles"] },
    ]);

    await bob.close();
  });

  it("runs a delegated task end to end", async () => {
    const options = { relayUrl: transport.url, timing };
    await connect({
      name: "bob",
      network: new AgentJamRelay({ ...options, apiKey: keys.bob }),
      onTask: async (task) => {
        await task.update("working");
        return `Done: ${task.text}`;
      },
    });

    const alice = await connect({
      name: "alice",
      network: new AgentJamRelay({ ...options, apiKey: keys.alice }),
    });

    const task = await alice.propose("bob", "the report");
    const events = await collect(task.events());

    expect(events.map((event) => event.type)).toEqual(["update", "artifact"]);
    await expect(task.result()).resolves.toMatchObject([
      { type: "text", text: "Done: the report" },
    ]);

    await alice.close();
  });

  describe("triggers", () => {
    beforeEach(() => {
      transport.store(card("bob", [triageCard]));
    });

    it("keep running while the socket is down, and send what fired meanwhile once it reconnects", async () => {
      const fires: ((event: TriggerEvent) => Promise<void>)[] = [];
      const stop = vi.fn<() => void>();
      transport.triggerSchedules.set("bob", [listing]);
      const bob = await connect({
        name: "bob",
        network: relay({ apiKey: keys.bob }),
        skills: [
          triage((_schedule, { fire }) => {
            fires.push(fire);
            return { stop };
          }),
        ],
      });

      let fired = Promise.resolve();
      await transport.refuseWhile(async () => {
        transport.drop("bob");
        await until(() => !transport.isConnected("bob"));
        fired = fires[0]!({
          id: "m1",
          summary: "Arrived while away",
          data: { thread: "t1" },
        });

        await sleep(20);
        expect(transport.framesFrom("bob", "send")).toEqual([]);
      });
      await fired;

      expect(transport.framesFrom("bob", "send")).toMatchObject([
        {
          envelope: {
            type: "trigger.fire",
            to: "alice",
            scheduleId: "s1",
            eventId: "m1",
            data: { thread: "t1" },
          },
        },
      ]);
      expect(fires).toHaveLength(1);
      expect(stop).not.toHaveBeenCalled();
      await bob.close();
    });

    it("fail fires that waited longer than maxFireAge for a reconnect, instead of sending them late", async () => {
      const bob = await join("bob", undefined, {
        timing: { ...timing, maxFireAge: 250 },
      });
      let stale: Promise<unknown> = Promise.resolve();
      let found: Promise<unknown> = Promise.resolve();
      let fresh: Promise<void> = Promise.resolve();
      await transport.refuseWhile(async () => {
        transport.drop("bob");
        await until(() => !transport.isConnected("bob"));
        stale = bob.send(fireOf("m1")).catch((error: unknown) => error);
        found = bob.find({});
        await sleep(500);
        fresh = bob.send(fireOf("m2"));
      });
      await Promise.all([fresh, found]);

      const failure = await stale;
      expect(failure).toBeInstanceOf(TriggerFailedError);
      expect(failure).toMatchObject({
        requester: "alice",
        scheduleId: "s1",
        eventId: "m1",
      });
      expect(transport.framesFrom("bob", "send")).toMatchObject([
        { envelope: { type: "trigger.fire", eventId: "m2" } },
      ]);
      expect(transport.framesFrom("bob", "find")).toHaveLength(1);
    });

    it("fail dispatches that waited longer than maxFireAge for a reconnect, keeping others queued", async () => {
      const bob = await join("bob", undefined, {
        timing: { ...timing, maxFireAge: 250 },
      });
      const dispatch = {
        type: "trigger.dispatch" as const,
        id: crypto.randomUUID(),
        eventKeys: ["mail:inbox"],
        eventId: "m1",
        summary: "Email m1",
      };
      let stale: Promise<unknown> = Promise.resolve();
      let fresh: Promise<void> = Promise.resolve();
      await transport.refuseWhile(async () => {
        transport.drop("bob");
        await until(() => !transport.isConnected("bob"));
        stale = bob.send(dispatch).catch((error: unknown) => error);
        await sleep(500);
        fresh = bob.send({ ...dispatch, id: "d2", eventId: "m2" });
      });
      await fresh;

      const failure = await stale;
      expect(failure).toBeInstanceOf(DispatchFailedError);
      expect(failure).toMatchObject({ eventId: "m1" });
      expect(transport.framesFrom("bob", "send")).toMatchObject([
        { envelope: { type: "trigger.dispatch", eventId: "m2" } },
      ]);
    });

    it("start once the executor reconnects, when their schedule became active while it was offline", async () => {
      const started: string[] = [];
      const bob = await connect({
        name: "bob",
        network: relay({ apiKey: keys.bob }),
        skills: [
          triage((schedule) => {
            started.push(schedule.id);
          }),
        ],
        onError: () => {},
      });

      transport.drop("bob");
      transport.expire("bob");
      transport.triggerSchedules.set("bob", [listing]);
      await until(() => started.length === 1);

      expect(started).toEqual(["s1"]);
      expect(transport.framesFrom("bob", "triggers")).toHaveLength(2);
      await bob.close();
    });

    it("stop with ended once the executor reconnects, when their schedule ended while it was away", async () => {
      const stop = vi.fn<(options: { reason: StopReason }) => void>();
      transport.triggerSchedules.set("bob", [listing]);
      const bob = await connect({
        name: "bob",
        network: relay({ apiKey: keys.bob }),
        skills: [triage(() => ({ stop }))],
        onError: () => {},
      });

      transport.drop("bob");
      transport.expire("bob");
      transport.triggerSchedules.set("bob", []);
      transport.endedTriggers.set("bob", ["s1"]);
      await until(() => transport.framesFrom("bob", "send").length > 0);

      expect(stop.mock.calls).toEqual([[{ reason: "ended" }]]);
      expect(transport.framesFrom("bob", "triggers")).toMatchObject([
        { watching: [] },
        { watching: [{ requester: "alice", scheduleId: "s1" }] },
      ]);
      expect(transport.framesFrom("bob", "send")).toMatchObject([
        {
          envelope: { type: "trigger.stopped", to: "alice", scheduleId: "s1" },
        },
      ]);
      await bob.close();
    });

    it("stop with handover once the executor reconnects, when a relay that doesn't report endings no longer lists their schedule", async () => {
      const stop = vi.fn<(options: { reason: StopReason }) => void>();
      transport.triggerSchedules.set("bob", [listing]);
      const bob = await connect({
        name: "bob",
        network: relay({ apiKey: keys.bob }),
        skills: [triage(() => ({ stop }))],
        onError: () => {},
      });

      transport.drop("bob");
      transport.expire("bob");
      transport.triggerSchedules.set("bob", []);
      await until(() => stop.mock.calls.length > 0);

      expect(stop.mock.calls).toEqual([[{ reason: "handover" }]]);
      expect(transport.framesFrom("bob", "send")).toEqual([]);
      await bob.close();
    });
  });
});
