import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  ConnectOptions,
  IncomingTask,
  OutgoingTask,
  Proposal,
  Schedule,
  Skill,
} from "../src/index.js";
import {
  accept,
  connect,
  defineSkill,
  isIntervalAtLeast,
  MemoryRelay,
  reject,
  TaskFailedError,
  TaskRejectedError,
} from "../src/index.js";
import { card, drain, join, launch, type LaunchOptions } from "./helpers.js";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

const start = new Date("2026-01-05T08:00:00Z");

const daily = { expression: "0 9 * * *" };

const settle = () => vi.advanceTimersByTimeAsync(0);

const reachFirstRun = () => vi.advanceTimersByTimeAsync(hour);

const report = (task: IncomingTask) => `Report ${task.id}`;

const textOf = async (run: OutgoingTask) => {
  const [artifact] = await run.result();
  return artifact?.type === "text" ? artifact.text : undefined;
};

/** Connects a "reporter" that runs every task it's given, and an "alice" to schedule them. */
const setup = async (
  reporter: Partial<LaunchOptions> = {},
  alice: Partial<LaunchOptions> = {},
) => {
  const relay = new MemoryRelay();
  const executor = await launch({
    name: "reporter",
    network: relay,
    onTask: report,
    ...reporter,
  });

  const requester = await launch({ name: "alice", network: relay, ...alice });
  return { relay, executor, requester };
};

/** Reads a schedule's runs in the background, which collects each once it settles. */
const follow = (schedule: Schedule) => {
  const runs: OutgoingTask[] = [];
  void drain(schedule.runs(), runs);
  return runs;
};

beforeEach(() => {
  vi.useFakeTimers({ now: start });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("schedule", () => {
  it("runs the task on each match of its cron, the first once the next match comes", async () => {
    const executed: IncomingTask[] = [];
    const { requester } = await setup({
      onTask: (task) => {
        executed.push(task);
        return report(task);
      },
    });

    const schedule = await requester.schedule("reporter", "Daily digest", {
      cron: daily,
    });
    const runs = schedule.runs()[Symbol.asyncIterator]();
    await settle();
    expect(executed).toEqual([]);

    await reachFirstRun();
    const first = await runs.next();
    expect(first.value).toMatchObject({
      id: `${schedule.id}:1`,
      to: "reporter",
      scheduleId: schedule.id,
    });
    expect(await textOf(first.value as OutgoingTask)).toBe(
      `Report ${schedule.id}:1`,
    );

    await vi.advanceTimersByTimeAsync(day);
    const second = await runs.next();
    expect(await textOf(second.value as OutgoingTask)).toBe(
      `Report ${schedule.id}:2`,
    );

    expect(schedule.to).toBe("reporter");
    expect(executed).toMatchObject([
      { from: "alice", text: "Daily digest", scheduleId: schedule.id },
      { from: "alice", text: "Daily digest", scheduleId: schedule.id },
    ]);
  });

  it("hands its runs to onRun while nothing reads them", async () => {
    const onRun = vi.fn<NonNullable<ConnectOptions["onRun"]>>();
    const { requester } = await setup({}, { onRun });

    const schedule = await requester.schedule("reporter", "Daily digest", {
      cron: daily,
    });
    await reachFirstRun();

    expect(onRun).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `${schedule.id}:1`,
        scheduleId: schedule.id,
      }),
      requester,
    );
  });

  it("hands onRun the runs a reader stopped before reaching", async () => {
    const onRun = vi.fn<NonNullable<ConnectOptions["onRun"]>>();
    const { requester } = await setup({}, { onRun });
    const schedule = await requester.schedule("reporter", "Daily digest", {
      cron: daily,
    });
    const runs = schedule.runs()[Symbol.asyncIterator]();

    await reachFirstRun();
    await vi.advanceTimersByTimeAsync(day);
    const first = await runs.next();
    await runs.return?.();

    expect(first.value).toMatchObject({ id: `${schedule.id}:1` });
    expect(onRun.mock.calls).toEqual([
      [expect.objectContaining({ id: `${schedule.id}:2` }), requester],
    ]);
  });

  it("hands every run the input the schedule was proposed with", async () => {
    const topics: string[][] = [];
    const digest = defineSkill({
      name: "digest",
      description: "Writes a digest",
      input: z.object({ topics: z.array(z.string()) }),
      perform: (task) => {
        topics.push(task.input.topics);
        return report(task);
      },
    });
    const { requester } = await setup({ skills: [digest] });

    await requester.schedule("reporter", "Daily digest", {
      cron: daily,
      skill: "digest",
      input: { topics: ["markets"] },
    });
    await reachFirstRun();
    await vi.advanceTimersByTimeAsync(day);

    expect(topics).toEqual([["markets"], ["markets"]]);
  });

  it("fails a run whose input the skill's schema no longer accepts", async () => {
    let open = true;
    const digest = {
      name: "digest",
      description: "Writes a digest",
      input: z.object({
        topics: z.array(z.string()).refine(() => open, "Topics are closed"),
      }),
    } satisfies Skill;
    const { requester } = await setup({ skills: [digest] });

    const schedule = await requester.schedule("reporter", "Daily digest", {
      cron: daily,
      skill: "digest",
      input: { topics: ["markets"] },
    });
    const runs = follow(schedule);
    await reachFirstRun();
    open = false;
    await vi.advanceTimersByTimeAsync(day);

    expect(await textOf(runs[0] as OutgoingTask)).toBe(
      `Report ${schedule.id}:1`,
    );
    await expect(runs[1]?.result()).rejects.toThrow(
      new TaskFailedError(
        `Input for the "digest" skill doesn't match its schema: input/topics: Topics are closed`,
      ),
    );
  });

  it("passes the cron and expiry to onProposal", async () => {
    const proposals: Proposal[] = [];
    const { requester } = await setup({
      onProposal: (proposal) => {
        proposals.push(proposal);
        return reject("Not today");
      },
    });

    const expiresAt = new Date(Date.now() + 7 * day);
    const scheduling = requester.schedule("reporter", "Weekly digest", {
      cron: { expression: "0 9 * * 1", timeZone: "America/New_York" },
      expiresAt,
    });

    await expect(scheduling).rejects.toBeInstanceOf(TaskRejectedError);
    await expect(scheduling).rejects.toMatchObject({ reason: "Not today" });
    expect(proposals).toEqual([
      {
        from: "alice",
        principal: "guest:alice",
        text: "Weekly digest",
        cron: { expression: "0 9 * * 1", timeZone: "America/New_York" },
        expiresAt,
        attachments: [],
      },
    ]);
  });

  it("reads a cron without a time zone in UTC", async () => {
    const proposals: Proposal[] = [];
    const { requester } = await setup({
      onProposal: (proposal) => {
        proposals.push(proposal);
        return accept();
      },
    });

    await requester.schedule("reporter", "Digest", { cron: daily });

    expect(proposals[0]?.cron).toEqual({ ...daily, timeZone: "UTC" });
  });

  it("runs on its cron's matches in its time zone", async () => {
    const executed: IncomingTask[] = [];
    const { requester } = await setup({
      onTask: (task) => {
        executed.push(task);
        return report(task);
      },
    });

    await requester.schedule("reporter", "Digest", {
      cron: { ...daily, timeZone: "America/New_York" },
    });
    await reachFirstRun();
    expect(executed).toEqual([]);

    await vi.advanceTimersByTimeAsync(5 * hour);
    expect(executed).toHaveLength(1);
  });

  it("starts no runs once rejected", async () => {
    const executed: IncomingTask[] = [];
    const { requester } = await setup({
      onProposal: () => reject("Busy"),
      onTask: (task) => {
        executed.push(task);
        return report(task);
      },
    });

    await expect(
      requester.schedule("reporter", "Digest", { cron: daily }),
    ).rejects.toBeInstanceOf(TaskRejectedError);
    await vi.advanceTimersByTimeAsync(3 * day);

    expect(executed).toEqual([]);
  });

  it("ends after its expiry", async () => {
    const { requester } = await setup();

    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
      expiresAt: new Date(Date.now() + 1.5 * day),
    });
    const runs = follow(schedule);
    await vi.advanceTimersByTimeAsync(3 * day);

    expect(await schedule.ended()).toBe("The schedule reached its expiry");
    expect(runs.map(({ id }) => id)).toEqual([
      `${schedule.id}:1`,
      `${schedule.id}:2`,
    ]);
  });

  it("stops running once the requester ends it", async () => {
    const executed: string[] = [];
    const { requester } = await setup({
      onTask: (task) => {
        executed.push(task.id);
        return report(task);
      },
    });

    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
    });
    await reachFirstRun();
    await schedule.end("No longer needed");
    await vi.advanceTimersByTimeAsync(3 * day);

    expect(await schedule.ended()).toBe("No longer needed");
    expect(executed).toEqual([`${schedule.id}:1`]);
  });

  it("stops running once the requester ends it by id, after the session holding its handle closed", async () => {
    const executed: string[] = [];
    const { relay, requester } = await setup({
      onTask: (task) => {
        executed.push(task.id);
        return report(task);
      },
    });
    const restarted = await connect({ name: "alice", network: relay });
    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
    });

    await reachFirstRun();
    await requester.close();
    await vi.advanceTimersByTimeAsync(day);
    await restarted.endSchedule("reporter", schedule.id, "No longer needed");
    await vi.advanceTimersByTimeAsync(3 * day);

    expect(executed).toEqual([`${schedule.id}:1`, `${schedule.id}:2`]);
  });

  it("closes the handle of a schedule the requester ends by id", async () => {
    const { requester } = await setup();
    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
    });

    await requester.endSchedule("reporter", schedule.id);

    expect(await schedule.ended()).toBe("The requester ended the schedule");
  });

  it("closes the handle in the session that proposed it once another session of the requester ends it by id", async () => {
    const { relay, requester } = await setup();
    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
    });
    const runs: OutgoingTask[] = [];
    const reading = drain(schedule.runs(), runs);
    const other = await connect({ name: "alice", network: relay });

    await reachFirstRun();
    await other.endSchedule("reporter", schedule.id, "Retiring");
    await vi.advanceTimersByTimeAsync(3 * day);

    await expect(schedule.ended()).resolves.toBe("Retiring");
    await expect(reading).resolves.toBeUndefined();
    expect(runs.map(({ id }) => id)).toEqual([`${schedule.id}:1`]);
  });

  it("tells the executor why the requester ended it by id", async () => {
    const relay = new MemoryRelay();
    const { connection, inbox } = await join(relay, card("reporter"));
    const alice = await launch({ name: "alice", network: relay });

    await alice.endSchedule("reporter", "digest", "Retiring");
    await connection.close();

    expect(inbox).toMatchObject([
      {
        type: "schedule.end",
        from: "alice",
        scheduleId: "digest",
        reason: "Retiring",
      },
    ]);
  });

  it("closes once the executor ends it", async () => {
    const relay = new MemoryRelay();
    const { connection, inbox } = await join(relay, card("reporter"));
    const alice = await launch({ name: "alice", network: relay });

    const scheduling = alice.schedule("reporter", "Digest", { cron: daily });
    await settle();
    const [proposal] = inbox;
    await connection.send({
      type: "task.accept",
      id: "accept",
      to: "alice",
      replyTo: proposal?.id ?? "",
    });
    const schedule = await scheduling;

    await connection.send({
      type: "schedule.end",
      id: "end",
      to: "alice",
      scheduleId: schedule.id,
      reason: "Retiring",
    });

    expect(await schedule.ended()).toBe("Retiring");
  });

  it("tells each party that ends it of its own ending, once", async () => {
    const relay = new MemoryRelay();
    const reporter = await join(relay, card("reporter"));
    const alice = await join(relay, card("alice"));
    const ending = { type: "schedule.end", scheduleId: "digest" } as const;
    await alice.connection.send({
      type: "task.propose",
      id: "digest",
      to: "reporter",
      text: "Digest",
      cron: daily,
    });
    await settle();
    await reporter.connection.send({
      type: "task.accept",
      id: "accept",
      to: "alice",
      replyTo: "digest",
    });

    await reporter.connection.send({ ...ending, id: "end", to: "alice" });
    await alice.connection.send({ ...ending, id: "again", to: "reporter" });
    await settle();

    expect(
      reporter.inbox.filter(({ type }) => type === "schedule.end"),
    ).toEqual([
      {
        ...ending,
        id: expect.any(String),
        from: "alice",
        to: "reporter",
        reason: "reporter ended the schedule",
      },
      { ...ending, id: "again", from: "alice", to: "reporter" },
    ]);
    expect(alice.inbox.filter(({ type }) => type === "schedule.end")).toEqual([
      { ...ending, id: "end", from: "reporter", to: "alice" },
    ]);
  });
});

describe("disconnects", () => {
  it("end the schedule for the executor once the requester closes", async () => {
    const executed: string[] = [];
    const { relay, requester } = await setup({
      onTask: (task) => {
        executed.push(task.id);
        return report(task);
      },
    });
    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
    });
    await reachFirstRun();
    await requester.close();

    await connect({ name: "alice", network: relay });
    await vi.advanceTimersByTimeAsync(3 * day);

    expect(executed).toEqual([`${schedule.id}:1`]);
  });

  it("end the schedule for the requester once the executor closes", async () => {
    const { executor, requester } = await setup();
    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
    });
    await settle();
    await executor.close();

    await expect(schedule.ended()).resolves.toBe("reporter disconnected");
  });

  it("forget a schedule still being proposed, and leave other agents' schedules alone", async () => {
    const relay = new MemoryRelay();
    const reporter = await join(relay, card("reporter"));
    const alice = await join(relay, card("alice"));
    const carol = await join(relay, card("carol"));
    const propose = (requester: typeof alice, id: string) =>
      requester.connection.send({
        type: "task.propose",
        id,
        to: "reporter",
        text: "Digest",
        cron: daily,
      });

    await propose(alice, "alice-digest");
    await propose(carol, "carol-digest");
    await reporter.connection.send({
      type: "task.accept",
      id: "accept",
      to: "carol",
      replyTo: "carol-digest",
    });
    await reachFirstRun();
    await alice.connection.close();
    await settle();

    expect(reporter.inbox.map(({ type }) => type)).toEqual([
      "task.propose",
      "task.propose",
      "task.recur",
      "disconnect",
    ]);
  });
});

describe("trigger subscriptions", () => {
  it("are refused for a schedule the sender doesn't run or that runs on a cron", async () => {
    const relay = new MemoryRelay();
    const reporter = await join(relay, card("reporter"));
    const alice = await join(relay, card("alice"));
    await alice.connection.send({
      type: "task.propose",
      id: "digest",
      to: "reporter",
      text: "Digest",
      cron: daily,
    });
    await settle();
    await reporter.connection.send({
      type: "task.accept",
      id: "accept",
      to: "alice",
      replyTo: "digest",
    });
    await settle();

    const subscribe = {
      type: "trigger.subscribe" as const,
      id: "subscribe",
      scheduleId: "digest",
      eventKeys: ["mail:inbox"],
    };

    await expect(
      reporter.connection.send({ ...subscribe, to: "alice" }),
    ).rejects.toThrow(
      '"reporter" runs no active trigger schedule "digest" for "alice"',
    );
    await expect(
      alice.connection.send({ ...subscribe, to: "reporter" }),
    ).rejects.toThrow(
      '"alice" runs no active trigger schedule "digest" for "reporter"',
    );
  });
});

describe("priced skills", () => {
  it("run every run of a schedule for free", async () => {
    const { requester } = await setup({
      skills: [
        {
          name: "digest",
          description: "Summarize the news",
          price: { model: "flat", amountCents: 50, currency: "usd" },
        },
      ],
    });

    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
      skill: "digest",
    });
    const runs = follow(schedule);
    await reachFirstRun();
    await vi.advanceTimersByTimeAsync(day);

    expect(await Promise.all(runs.map((run) => textOf(run)))).toEqual([
      `Report ${schedule.id}:1`,
      `Report ${schedule.id}:2`,
    ]);
  });
});

describe("executor", () => {
  it("accepts schedules with the default onProposal", async () => {
    const { requester } = await setup();

    const schedule = await requester.schedule("reporter", "Digest", {
      cron: daily,
    });

    expect(schedule.id).toEqual(expect.any(String));
  });

  it("accepts schedules onProposal approves, such as ones running at most hourly", async () => {
    const { requester } = await setup({
      onProposal: ({ cron }) =>
        cron && isIntervalAtLeast(cron, hour)
          ? accept()
          : reject("Hourly at most"),
    });

    await expect(
      requester.schedule("reporter", "Digest", {
        cron: { expression: "*/5 * * * *" },
      }),
    ).rejects.toMatchObject({ reason: "Hourly at most" });
    await expect(
      requester.schedule("reporter", "Digest", { cron: daily }),
    ).resolves.toMatchObject({ to: "reporter" });
  });
});
