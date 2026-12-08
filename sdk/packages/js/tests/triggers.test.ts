import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  Connection,
  ConnectOptions,
  IncomingTask,
  OutgoingTask,
  Proposal,
  Schedule,
  Skill,
  StopReason,
  Trigger,
  TriggerContext,
  TriggerEvent,
  TriggerListing,
  TriggerSchedule,
  Verdict,
  WatchedSchedule,
} from "../src/index.js";
import {
  accept,
  connect,
  MemoryRelay,
  oauthConnection,
  reject,
  TriggerFailedError,
} from "../src/index.js";
import { grafanaConnection } from "../src/platforms/grafana.js";
import { drain, launch, type LaunchOptions, manualRelay } from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

type ListTriggers = NonNullable<Connection["triggers"]>;

const day = 24 * 60 * 60 * 1000;

const daily = { count: 1, unit: "day" } as const;

const flatPrice = { model: "flat", amountCents: 50, currency: "usd" } as const;

const fromBoss = { name: "new-email", config: { from: "boss@acme.com" } };

const settle = () => vi.advanceTimersByTimeAsync(0);

const report = (task: IncomingTask) => `Triaged ${task.event?.id}`;

const textOf = async (run: OutgoingTask) => {
  const [artifact] = await run.result();
  return artifact?.type === "text" ? artifact.text : undefined;
};

const senderKeys = ({ config }: TriggerSchedule) => [
  `mail:${String(config.from)}`,
];

/**
 * A "new-email" trigger that records the schedules it watches, how to fire them, and which stopped,
 * subscribing each to the keys `eventKeys` assigns it, if given.
 */
const mailbox = (eventKeys?: (schedule: TriggerSchedule) => string[]) => {
  const started: TriggerSchedule[] = [];
  const stopped: { id: string; reason: StopReason }[] = [];
  const fires = new Map<string, (event: TriggerEvent) => Promise<void>>();

  const trigger: Trigger = {
    description: "Fires for each new email from a sender",
    config: {
      type: "object",
      properties: { from: { type: "string" } },
      required: ["from"],
    },
    onScheduleActive: (schedule, { fire }) => {
      started.push(schedule);
      fires.set(schedule.id, fire);

      return {
        ...(eventKeys && { eventKeys: eventKeys(schedule) }),
        stop: ({ reason }) => {
          stopped.push({ id: schedule.id, reason });
        },
      };
    },
  };

  const fire = (scheduleId: string, event: TriggerEvent) => {
    const send = fires.get(scheduleId);
    if (!send) throw new Error(`No trigger started for ${scheduleId}`);
    return send(event);
  };

  return { trigger, started, stopped, fire };
};

const triage = (trigger: Trigger, price?: Skill["price"]): Skill => ({
  name: "triage",
  description: "Triages email",
  triggers: { "new-email": trigger },
  ...(price && { price }),
});

/** Connects an "inbox" executor with the mailbox trigger, and an "alice" to schedule it. */
const setup = async (inbox: Partial<LaunchOptions> = {}, box = mailbox()) => {
  const relay = new ScriptedRelay();
  const options = {
    name: "inbox",
    network: relay,
    skills: [triage(box.trigger)],
    onTask: report,
    ...inbox,
  };

  const executor = await launch(options);
  const requester = await launch({ name: "alice", network: relay });
  return { relay, box, options, executor, requester };
};

const listed = (id: string): TriggerSchedule => ({
  id,
  from: "alice",
  principal: "guest:alice",
  text: "Triage",
  skill: "triage",
  trigger: "new-email",
  config: { from: "boss@acme.com" },
});

const watched = (scheduleId: string): WatchedSchedule => ({
  requester: "alice",
  scheduleId,
});

const listTriggersOf =
  (schedules: TriggerSchedule[]): ListTriggers =>
  async () => ({ schedules, ended: [] });

/** Reads a schedule's runs in the background. */
const follow = (schedule: Schedule) => {
  const runs: OutgoingTask[] = [];
  void drain(schedule.runs(), runs);
  return runs;
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("trigger schedules", () => {
  it("start the trigger once accepted, with the requester's config", async () => {
    const { box, requester } = await setup();

    const expiresAt = new Date(Date.now() + 7 * day);
    const schedule = await requester.schedule("inbox", "Triage my email", {
      skill: "triage",
      trigger: fromBoss,
      expiresAt,
    });
    await settle();

    expect(box.started).toEqual([
      {
        id: schedule.id,
        from: "alice",
        principal: "guest:alice",
        text: "Triage my email",
        skill: "triage",
        trigger: "new-email",
        config: { from: "boss@acme.com" },
        expiresAt,
      },
    ]);
  });

  it("start the trigger with the requester's input", async () => {
    const box = mailbox();
    const { requester } = await setup(
      {
        skills: [
          { ...triage(box.trigger), input: z.object({ label: z.string() }) },
        ],
      },
      box,
    );

    await requester.schedule("inbox", "Triage my email", {
      skill: "triage",
      trigger: fromBoss,
      input: { label: "urgent" },
    });
    await settle();

    expect(box.started).toMatchObject([{ input: { label: "urgent" } }]);
  });

  it("run once per fired event, which both agents see", async () => {
    const executed: IncomingTask[] = [];
    const { box, requester } = await setup({
      onTask: (task) => {
        executed.push(task);
        return report(task);
      },
    });

    const schedule = await requester.schedule("inbox", "Triage my email", {
      skill: "triage",
      trigger: fromBoss,
    });
    const runs = follow(schedule);
    await settle();

    const first = { id: "m1", summary: "Email from boss about Q3" };
    await box.fire(schedule.id, first);
    await box.fire(schedule.id, first);
    await box.fire(schedule.id, { id: "m2", summary: "Email from boss" });
    await settle();

    expect(runs.map(({ id, event }) => ({ id, event }))).toEqual([
      { id: `${schedule.id}:1`, event: first },
      {
        id: `${schedule.id}:2`,
        event: { id: "m2", summary: "Email from boss" },
      },
    ]);
    expect(await textOf(runs[0] as OutgoingTask)).toBe("Triaged m1");
    expect(executed.map(({ event }) => event?.id)).toEqual(["m1", "m2"]);
  });

  it("hand an event's data to the executor alone", async () => {
    const executed: IncomingTask[] = [];
    const { box, requester } = await setup({
      onTask: (task) => {
        executed.push(task);
        return report(task);
      },
    });

    const schedule = await requester.schedule("inbox", "Triage my email", {
      skill: "triage",
      trigger: fromBoss,
    });
    const runs = follow(schedule);
    await settle();

    const data = { messageId: "m1", $from: "boss@example.com" };
    await box.fire(schedule.id, { id: "m1", summary: "Email", data });
    await settle();

    expect(executed.map(({ event }) => event)).toEqual([
      { id: "m1", summary: "Email", name: "new-email", data },
    ]);
    expect(runs.map(({ event }) => event)).toEqual([
      { id: "m1", summary: "Email" },
    ]);
  });

  it("let runs overlap, unlike cron schedules", async () => {
    const blocked = Promise.withResolvers<string>();
    const started: string[] = [];
    const { box, requester } = await setup({
      onTask: (task) => {
        started.push(task.id);
        return task.event?.id === "m1" ? blocked.promise : report(task);
      },
    });

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();
    await box.fire(schedule.id, { id: "m1", summary: "First" });
    await box.fire(schedule.id, { id: "m2", summary: "Second" });
    await settle();
    blocked.resolve("Late");

    expect(started).toEqual([`${schedule.id}:1`, `${schedule.id}:2`]);
  });

  it("stop the trigger once the requester ends the schedule, ignoring later fires", async () => {
    const executed: string[] = [];
    const { box, requester } = await setup({
      onTask: (task) => {
        executed.push(task.id);
        return report(task);
      },
    });

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();
    await schedule.end("Inbox zero");
    await settle();
    await box.fire(schedule.id, { id: "m1", summary: "Too late" });
    await settle();

    expect(box.stopped).toEqual([{ id: schedule.id, reason: "ended" }]);
    expect(executed).toEqual([]);
  });

  it("stop the trigger once the executor ends the schedule, telling the relay it stopped", async () => {
    const { relay, box, executor, requester } = await setup();

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();
    await executor.endSchedule("alice", schedule.id, "Mailbox closed");
    await settle();

    expect(box.stopped).toEqual([{ id: schedule.id, reason: "ended" }]);
    expect(relay.sent).toContainEqual({
      type: "trigger.stopped",
      from: "inbox",
      to: "alice",
      scheduleId: schedule.id,
      id: expect.any(String),
    });
    await expect(schedule.ended()).resolves.toBe("Mailbox closed");
  });

  it("stop the trigger once the schedule expires", async () => {
    const { box, requester } = await setup();

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
      expiresAt: new Date(Date.now() + day),
    });
    await vi.advanceTimersByTimeAsync(2 * day);

    expect(await schedule.ended()).toBe("The schedule reached its expiry");
    expect(box.stopped).toEqual([{ id: schedule.id, reason: "ended" }]);
  });

  it("stop when the executor closes, which ends the schedule for good", async () => {
    const { box, options, executor, requester } = await setup();

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();
    await executor.close();
    await connect(options);
    await settle();

    expect(box.stopped).toEqual([{ id: schedule.id, reason: "closing" }]);
    expect(box.started).toHaveLength(1);
    await expect(schedule.ended()).resolves.toBe("inbox disconnected");
  });

  it("are restarted only while active", async () => {
    const { box, options, executor, requester } = await setup();

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();
    await executor.close();
    await schedule.end("Done");
    await connect(options);
    await settle();

    expect(box.started).toHaveLength(1);
  });

  it("pass the trigger and budget to onProposal", async () => {
    const proposals: Proposal[] = [];
    const box = mailbox();
    const { requester } = await setup(
      {
        skills: [triage(box.trigger, flatPrice)],
        onProposal: (proposal) => {
          proposals.push(proposal);
          return reject("Not today");
        },
      },
      box,
    );

    const budget = { period: daily, maxRuns: 20, maxAmountCents: 500 };
    await expect(
      requester.schedule("inbox", "Triage", {
        skill: "triage",
        trigger: fromBoss,
        budget,
      }),
    ).rejects.toMatchObject({ reason: "Not today" });
    expect(proposals).toEqual([
      {
        from: "alice",
        principal: "guest:alice",
        text: "Triage",
        skill: "triage",
        trigger: fromBoss,
        budget,
        attachments: [],
      },
    ]);
  });

  it("refuse a trigger the skill doesn't declare", async () => {
    const { requester } = await setup();

    await expect(
      requester.schedule("inbox", "Triage", {
        skill: "triage",
        trigger: { name: "new-sms", config: {} },
      }),
    ).rejects.toThrow('inbox has no trigger named "new-sms" for this skill');
  });

  it("refuse a trigger the skill doesn't declare before onProposal sees it", async () => {
    const onProposal = vi.fn<() => Verdict>(() => accept());
    const { requester } = await setup({ onProposal });

    await expect(
      requester.schedule("inbox", "Triage", {
        skill: "triage",
        trigger: { name: "new-sms", config: {} },
      }),
    ).rejects.toThrow('inbox has no trigger named "new-sms" for this skill');
    expect(onProposal).not.toHaveBeenCalled();
  });

  it("take an optional budget on a priced skill", async () => {
    const box = mailbox();
    const { requester } = await setup(
      { skills: [triage(box.trigger, flatPrice)] },
      box,
    );

    await expect(
      requester.schedule("inbox", "Triage", {
        skill: "triage",
        trigger: fromBoss,
      }),
    ).resolves.toMatchObject({ to: "inbox" });
    await expect(
      requester.schedule("inbox", "Triage", {
        skill: "triage",
        trigger: fromBoss,
        budget: { period: daily, maxAmountCents: 500 },
      }),
    ).resolves.toMatchObject({ to: "inbox" });
  });

  it("report a trigger that fails to activate", async () => {
    const errors: unknown[] = [];
    const failure = new Error("Mail API is down");
    const box = mailbox();
    const failing: Trigger = {
      ...box.trigger,
      onScheduleActive: () => {
        throw failure;
      },
    };
    const { requester } = await setup({
      skills: [triage(failing)],
      onError: (error) => errors.push(error),
    });

    await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();

    expect(errors).toEqual([failure]);
  });

  it("give the hook the schedule's connected accounts", async () => {
    const refused = Promise.withResolvers<unknown>();
    const box = mailbox();
    const gmail = oauthConnection({
      provider: "gmail",
      scopes: ["gmail.readonly"],
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://inbox.example/oauth/callback",
      endpoints: {
        authorize: "https://gmail.example/authorize",
        token: "https://gmail.example/token",
      },
    });
    const reading: Trigger = {
      ...box.trigger,
      onScheduleActive: async (_schedule, { credentials }) => {
        await credentials(gmail).catch(refused.resolve);
      },
    };
    const { requester } = await setup({ skills: [triage(reading)] });

    await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();

    await expect(refused.promise).resolves.toHaveProperty(
      "message",
      'The "triage" skill declares no gmail connection',
    );
  });
});

const dispatched = (id: string, eventKeys = ["mail:boss@acme.com"]) => ({
  eventKeys,
  id,
  summary: `Email ${id}`,
  data: { messageId: id },
});

describe("event keys", () => {
  it("start a run of the subscribed schedule once per dispatched event", async () => {
    const executed: IncomingTask[] = [];
    const { executor, requester } = await setup(
      {
        onTask: (task) => {
          executed.push(task);
          return report(task);
        },
      },
      mailbox(senderKeys),
    );

    const schedule = await requester.schedule("inbox", "Triage my email", {
      skill: "triage",
      trigger: fromBoss,
    });
    const runs = follow(schedule);
    await settle();

    await executor.dispatch(dispatched("m1"));
    await executor.dispatch(dispatched("m1"));
    await executor.dispatch(dispatched("m2", ["mail:carol@acme.com"]));
    await settle();

    expect(runs.map(({ event }) => event)).toEqual([
      { id: "m1", summary: "Email m1" },
    ]);
    expect(executed.map(({ event }) => event)).toEqual([
      {
        id: "m1",
        summary: "Email m1",
        name: "new-email",
        data: { messageId: "m1" },
      },
    ]);
  });

  it("start a run of every schedule subscribed to one of the event's keys", async () => {
    const { executor, requester } = await setup({}, mailbox(senderKeys));

    const boss = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    const carol = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: { name: "new-email", config: { from: "carol@acme.com" } },
    });
    const [bossRuns, carolRuns] = [follow(boss), follow(carol)];
    await settle();

    await executor.dispatch(
      dispatched("m1", ["mail:boss@acme.com", "mail:carol@acme.com"]),
    );
    await settle();

    expect(bossRuns.map(({ id }) => id)).toEqual([`${boss.id}:1`]);
    expect(carolRuns.map(({ id }) => id)).toEqual([`${carol.id}:1`]);
  });

  it("run events another session of the executor dispatches", async () => {
    const box = mailbox(senderKeys);
    const { options, requester } = await setup({}, box);

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    const runs = follow(schedule);
    await settle();
    const webhook = await connect(options);
    await webhook.dispatch(dispatched("m1"));
    await settle();

    expect(box.started).toHaveLength(1);
    expect(await textOf(runs[0] as OutgoingTask)).toBe("Triaged m1");
  });

  it("don't run once the schedule ends", async () => {
    const executed: string[] = [];
    const { executor, requester } = await setup(
      {
        onTask: (task) => {
          executed.push(task.id);
          return report(task);
        },
      },
      mailbox(senderKeys),
    );

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();
    await schedule.end("Inbox zero");
    await settle();
    await executor.dispatch(dispatched("m1"));
    await settle();

    expect(executed).toEqual([]);
  });

  it("are sent for each schedule as its hook returns them, again whenever the executor connects", async () => {
    const box = mailbox(senderKeys);
    const { relay, sent } = manualRelay(listTriggersOf([listed("s1")]));
    const options = {
      name: "inbox",
      network: relay,
      skills: [triage(box.trigger)],
    };

    const first = await launch(options);
    await settle();
    await first.close();
    await connect(options);
    await settle();

    const subscribe = {
      type: "trigger.subscribe",
      to: "alice",
      scheduleId: "s1",
      eventKeys: ["mail:boss@acme.com"],
    };
    expect(sent).toMatchObject([subscribe, subscribe]);
    expect(box.stopped).toEqual([{ id: "s1", reason: "closing" }]);
  });

  it("are all a hook needs to return, ending its schedule without a stop", async () => {
    const errors: unknown[] = [];
    const keysOnly: Trigger = {
      ...mailbox().trigger,
      onScheduleActive: (schedule) => ({ eventKeys: senderKeys(schedule) }),
    };
    const { executor, requester } = await setup({
      skills: [triage(keysOnly)],
      onError: (error) => errors.push(error),
    });

    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    const runs = follow(schedule);
    await settle();
    await executor.dispatch(dispatched("m1"));
    await settle();
    await schedule.end("Inbox zero");
    await settle();

    expect(await textOf(runs[0] as OutgoingTask)).toBe("Triaged m1");
    expect(errors).toEqual([]);
  });

  it("aren't sent for a hook that returns nothing", async () => {
    const silent: Trigger = {
      ...mailbox().trigger,
      onScheduleActive: () => {},
    };
    const { relay, sent } = manualRelay(listTriggersOf([listed("s1")]));

    await launch({ name: "inbox", network: relay, skills: [triage(silent)] });
    await settle();

    expect(sent).toEqual([]);
  });

  it("aren't sent once the schedule stopped before its hook returned", async () => {
    const activated = Promise.withResolvers<void>();
    const box = mailbox();
    const slow: Trigger = {
      ...box.trigger,
      onScheduleActive: async () => {
        await activated.promise;

        return { eventKeys: ["mail:boss@acme.com"] };
      },
    };
    const { relay, deliver, sent } = manualRelay(
      listTriggersOf([listed("s1")]),
    );
    await launch({ name: "inbox", network: relay, skills: [triage(slow)] });

    const ending = deliver({
      type: "schedule.end",
      id: "end",
      from: "alice",
      to: "inbox",
      scheduleId: "s1",
    });
    activated.resolve();
    await ending;
    await settle();

    expect(sent.map(({ type }) => type)).toEqual([
      "collect",
      "trigger.stopped",
    ]);
  });

  it("report a subscription the relay refuses", async () => {
    const errors: unknown[] = [];
    const box = mailbox(senderKeys);
    const refusal = new Error("Schedule isn't active");
    const { relay } = manualRelay(listTriggersOf([listed("s1")]));
    const refusing = {
      ...relay,
      connect: async (...args: Parameters<typeof relay.connect>) => ({
        ...(await relay.connect(...args)),
        send: async () => {
          throw refusal;
        },
      }),
    };

    await launch({
      name: "inbox",
      network: refusing,
      skills: [triage(box.trigger)],
      onError: (error) => errors.push(error),
    });
    await settle();

    expect(errors).toEqual([refusal]);
  });
});

describe("listed trigger schedules", () => {
  it("start before connect() resolves", async () => {
    const box = mailbox();
    const { relay } = manualRelay(listTriggersOf([listed("s1"), listed("s2")]));

    await launch({
      name: "inbox",
      network: relay,
      skills: [triage(box.trigger)],
    });

    expect(box.started.map(({ id }) => id)).toEqual(["s1", "s2"]);
  });

  it("are reconciled once the relay replaces the session", async () => {
    const box = mailbox();
    let schedules = [listed("s1"), listed("s2")];
    const { relay, replaceSession } = manualRelay(async () => ({
      schedules,
      ended: [],
    }));
    await launch({
      name: "inbox",
      network: relay,
      skills: [triage(box.trigger)],
      onError: () => {},
    });

    schedules = [listed("s2"), listed("s3")];
    replaceSession();
    await settle();

    expect(box.started.map(({ id }) => id)).toEqual(["s1", "s2", "s3"]);
    expect(box.stopped).toEqual([{ id: "s1", reason: "handover" }]);
  });

  it("aren't started once their schedule ends while they're being listed", async () => {
    const box = mailbox();
    const listing = Promise.withResolvers<TriggerListing>();
    let calls = 0;
    const { relay, deliver, replaceSession } = manualRelay(async () => {
      calls += 1;
      return calls === 1 ? { schedules: [], ended: [] } : listing.promise;
    });
    await launch({
      name: "inbox",
      network: relay,
      skills: [triage(box.trigger)],
      onError: () => {},
    });

    replaceSession();
    await deliver({
      type: "schedule.end",
      id: "end",
      from: "alice",
      to: "inbox",
      scheduleId: "s1",
    });
    listing.resolve({ schedules: [listed("s1")], ended: [] });
    await settle();

    expect(box.started).toEqual([]);
  });

  it("stop with ended once the relay reports that a watched schedule ended, telling it the trigger stopped", async () => {
    const box = mailbox();
    const list = vi.fn<ListTriggers>(
      listTriggersOf([listed("s1"), listed("s2")]),
    );
    const { relay, sent, replaceSession } = manualRelay(list);
    await launch({
      name: "inbox",
      network: relay,
      skills: [triage(box.trigger)],
      onError: () => {},
    });

    list.mockResolvedValueOnce({
      schedules: [listed("s2")],
      ended: [watched("s1")],
    });
    replaceSession();
    await settle();

    expect(list.mock.calls).toEqual([[[]], [[watched("s1"), watched("s2")]]]);
    expect(box.stopped).toEqual([{ id: "s1", reason: "ended" }]);
    expect(sent).toMatchObject([
      { type: "trigger.stopped", to: "alice", scheduleId: "s1" },
    ]);
  });

  it("stop once when their schedule.end arrives while the relay reports that they ended", async () => {
    const box = mailbox();
    const listing = Promise.withResolvers<TriggerListing>();
    const list = vi.fn<ListTriggers>(listTriggersOf([listed("s1")]));
    const { relay, deliver, sent, replaceSession } = manualRelay(list);
    await launch({
      name: "inbox",
      network: relay,
      skills: [triage(box.trigger)],
      onError: () => {},
    });

    list.mockReturnValueOnce(listing.promise);
    replaceSession();
    await deliver({
      type: "schedule.end",
      id: "end",
      from: "alice",
      to: "inbox",
      scheduleId: "s1",
    });
    listing.resolve({ schedules: [], ended: [watched("s1")] });
    await settle();

    expect(box.stopped).toEqual([{ id: "s1", reason: "ended" }]);
    expect(sent.map(({ type }) => type)).toEqual([
      "collect",
      "trigger.stopped",
    ]);
  });

  it("aren't requested by agents without triggers", async () => {
    const list = vi.fn<ListTriggers>(listTriggersOf([]));
    const { relay } = manualRelay(list);

    await launch({ name: "inbox", network: relay, onTask: report });

    expect(list).not.toHaveBeenCalled();
  });
});

describe("started trigger schedules", () => {
  it("start once the relay says the schedule is active, not when accepted", async () => {
    const box = mailbox();
    const { relay, deliver, sent } = manualRelay();
    await launch({
      name: "inbox",
      network: relay,
      skills: [triage(box.trigger)],
      onTask: report,
    });

    await deliver({
      type: "task.propose",
      id: "s1",
      from: "alice",
      to: "inbox",
      text: "Triage",
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();

    expect(sent).toMatchObject([{ type: "task.accept", replyTo: "s1" }]);
    expect(box.started).toEqual([]);

    await deliver({
      type: "schedule.start",
      id: "s1:start",
      from: "alice",
      to: "inbox",
      scheduleId: "s1",
      text: "Triage",
      skill: "triage",
      trigger: "new-email",
      config: fromBoss.config,
      expiresAt: "2030-01-01T00:00:00.000Z",
    });

    expect(box.started).toEqual([
      {
        ...listed("s1"),
        expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      },
    ]);
  });
});

const grafana = grafanaConnection();

/** Schedules an "inbox" whose trigger reaches a Grafana account, recording its requests, and stops through `stop`. */
const watchGrafana = async (
  stop: (reason: StopReason, context: TriggerContext) => Promise<void>,
  inbox: Partial<LaunchOptions> = {},
) => {
  const requests: string[] = [];
  const contexts: TriggerContext[] = [];
  const relay = new MemoryRelay({
    secrets: {
      grafana: {
        fetch: (request) => {
          requests.push(`${request.method} ${request.url}`);

          return new Response("ok");
        },
      },
    },
  });

  const watching: Trigger = {
    ...mailbox().trigger,
    onScheduleActive: (_schedule, context) => {
      contexts.push(context);

      return { stop: ({ reason }) => stop(reason, context) };
    },
  };

  await launch({
    name: "inbox",
    network: relay,
    skills: [{ ...triage(watching), connections: [grafana] }],
    onTask: report,
    ...inbox,
  });

  const requester = await launch({ name: "alice", network: relay });
  const schedule = await requester.schedule("inbox", "Triage", {
    skill: "triage",
    trigger: fromBoss,
  });
  await settle();

  const fetchWatches = () =>
    contexts[0]?.connectionFetch(grafana)("/api/watches");

  return { requests, schedule, fetchWatches };
};

describe("trigger stops", () => {
  it("reach an ended schedule's connections until they resolve", async () => {
    const reasons: StopReason[] = [];
    const errors: unknown[] = [];
    const { requests, schedule } = await watchGrafana(
      async (reason, { connectionFetch }) => {
        reasons.push(reason);
        await connectionFetch(grafana)("/api/watches/1", {
          method: "DELETE",
        });
      },
      { onError: (error) => errors.push(error) },
    );

    await schedule.end("Inbox zero");
    await settle();

    expect(reasons).toEqual(["ended"]);
    expect(requests).toEqual(["DELETE https://grafana.test/api/watches/1"]);
    expect(errors).toEqual([]);
  });

  it("report a stop that runs past 30 seconds, which still reaches the schedule's connections", async () => {
    const errors: unknown[] = [];
    const { schedule, fetchWatches } = await watchGrafana(
      () => new Promise(() => {}),
      { onError: (error) => errors.push(error) },
    );

    await schedule.end("Inbox zero");
    await vi.advanceTimersByTimeAsync(29_000);
    const late = await fetchWatches();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(late?.ok).toBe(true);
    expect(errors).toMatchObject([
      {
        message: `The trigger of schedule alice/${schedule.id} didn't stop within 30 seconds`,
      },
    ]);
  });

  it("get handover once the relay hands the schedule to another session, whose trigger starts", async () => {
    const box = mailbox();
    const { relay, options, executor, requester } = await setup({}, box);
    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();
    await connect(options);

    await executor.drain({ deadlineMs: 0 });
    relay.handOverWatch("alice", schedule.id, { from: 0, to: 1 });
    await settle();

    expect(box.stopped).toEqual([{ id: schedule.id, reason: "handover" }]);
    expect(box.started.map(({ id }) => id)).toEqual([schedule.id, schedule.id]);
  });

  it("get closing once a draining session no other session relieved closes", async () => {
    const box = mailbox();
    const { executor, requester } = await setup({}, box);
    const schedule = await requester.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: fromBoss,
    });
    await settle();

    await executor.drain({ deadlineMs: 0 });
    await settle();
    const drained = [...box.stopped];
    await executor.close();

    expect(drained).toEqual([]);
    expect(box.stopped).toEqual([{ id: schedule.id, reason: "closing" }]);
  });
});

describe("failed trigger fires", () => {
  it("are reported to onError with the event to fire again", async () => {
    const { relay, deliver } = manualRelay();
    const onError = vi.fn<NonNullable<ConnectOptions["onError"]>>();
    await launch({ name: "inbox", network: relay, onTask: report, onError });

    await deliver({
      type: "trigger.failed",
      id: "s1:msg_1:failed",
      from: "alice",
      to: "inbox",
      scheduleId: "s1",
      eventId: "msg_1",
      error: "Billing stayed unavailable",
    });

    const [failure] = onError.mock.lastCall ?? [];
    expect(failure).toBeInstanceOf(TriggerFailedError);
    expect(failure).toMatchObject({
      requester: "alice",
      scheduleId: "s1",
      eventId: "msg_1",
      message:
        "Event msg_1 of alice's schedule s1 didn't start a run: Billing stayed unavailable",
    });
  });
});

describe("trigger declarations", () => {
  it("are advertised on the card without their start", async () => {
    const { box, requester } = await setup();

    const [found] = await requester.find({ skill: "triage" });

    expect(found?.skills).toEqual([
      {
        name: "triage",
        description: "Triages email",
        triggers: [
          {
            name: "new-email",
            description: box.trigger.description,
            config: box.trigger.config,
          },
        ],
      },
    ]);
  });

  it("are checked by the default onProposal", async () => {
    const { relay, deliver, sent } = manualRelay();
    await launch({
      name: "inbox",
      network: relay,
      skills: [{ name: "triage", description: "Triages email" }],
      onTask: report,
    });

    await deliver({
      type: "task.propose",
      id: "p1",
      from: "alice",
      to: "inbox",
      text: "Triage",
      skill: "triage",
      trigger: fromBoss,
    });

    expect(sent).toMatchObject([
      {
        type: "task.reject",
        replyTo: "p1",
        reason: 'inbox has no trigger named "new-email" for this skill',
      },
    ]);
  });
});
