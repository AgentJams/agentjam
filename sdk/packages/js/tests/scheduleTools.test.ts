import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Agent,
  Connection,
  IncomingTask,
  ListedSchedule,
  ScheduleView,
  TaskView,
  Trigger,
} from "../src/index.js";
import { AgentJamError, MemoryRelay } from "../src/index.js";
import { extendedRelay, launch, type LaunchOptions } from "./helpers.js";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

const start = new Date("2026-01-05T08:00:00Z");

const settle = () => vi.advanceTimersByTimeAsync(0);

const report = (task: IncomingTask) => `Report ${task.id}`;

const parse = (output: string) => JSON.parse(output) as Record<string, unknown>;

const mailbox: Trigger = {
  description: "Fires for each new email",
  config: { type: "object", properties: {} },
  onScheduleActive: () => ({ eventKeys: ["mail:inbox"] }),
};

const listedOf = (
  scheduleId: string,
  fields: Partial<ListedSchedule> = {},
): ListedSchedule => ({
  scheduleId,
  executor: "reporter",
  text: "Daily digest",
  cadence: { kind: "cron", expression: "0 9 * * *", timeZone: "UTC" },
  status: "active",
  runs: 0,
  upcoming: [],
  createdAt: start.toISOString(),
  unread: 0,
  ...fields,
});

/**
 * Connects a "reporter" that runs every task it's given, and an "alice" whose model uses the schedule tools, whose
 * connection also answers with `methods`.
 */
const setup = async (
  reporter: Partial<LaunchOptions> = {},
  methods: Partial<Connection> = {},
) => {
  const relay = new MemoryRelay();
  const executor = await launch({
    name: "reporter",
    network: relay,
    onTask: report,
    skills: [
      { name: "digest", description: "Writes a digest" },
      {
        name: "triage",
        description: "Triages email",
        triggers: { "new-email": mailbox },
      },
    ],
    ...reporter,
  });

  const requester = await launch({
    name: "alice",
    network: extendedRelay(relay, methods),
  });

  return { relay, executor, requester };
};

const callTool = async (agent: Agent, name: string, input: unknown) => {
  const found = agent.tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`${agent.name} has no tool named ${name}`);

  return (await found.execute(input)).text;
};

const scheduleDaily = async (agent: Agent) =>
  parse(
    await callTool(agent, "schedule_task", {
      agent: "reporter",
      task: "Daily digest",
      cron: "0 9 * * *",
      timeZone: "UTC",
    }),
  );

beforeEach(() => {
  vi.useFakeTimers({ now: start });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("schedule tools", () => {
  it("schedule_task schedules a cron task and says when it runs next", async () => {
    const { requester } = await setup();

    const scheduled = await scheduleDaily(requester);

    expect(scheduled).toEqual({
      scheduleId: expect.any(String),
      agent: "reporter",
      status: "active",
      cron: "0 9 * * *",
      timeZone: "UTC",
      nextRunAt: "2026-01-05T09:00:00.000Z",
      runs: 0,
      instruction: expect.stringContaining("get_schedule"),
    });
  });

  it("get_schedule returns each run that ended since the last check once, with its result", async () => {
    const { requester } = await setup();
    const { scheduleId } = await scheduleDaily(requester);

    await vi.advanceTimersByTimeAsync(hour + day);
    const first = parse(
      await callTool(requester, "get_schedule", { scheduleId }),
    );
    const second = parse(
      await callTool(requester, "get_schedule", { scheduleId }),
    );

    expect(first).toEqual({
      scheduleId,
      agent: "reporter",
      status: "active",
      cron: "0 9 * * *",
      timeZone: "UTC",
      nextRunAt: "2026-01-07T09:00:00.000Z",
      runs: 2,
      running: [],
      finished: [1, 2].map((run) => ({
        taskId: `${String(scheduleId)}:${run}`,
        status: "completed",
        artifacts: [
          {
            id: expect.any(String),
            type: "text",
            text: `Report ${String(scheduleId)}:${run}`,
          },
        ],
      })),
      followUps: [],
    });
    expect(second).toMatchObject({ runs: 2, finished: [], followUps: [] });
  });

  it("get_schedule lists the runs still working and why runs failed", async () => {
    const finish = Promise.withResolvers<void>();
    let runs = 0;
    const { requester } = await setup({
      onTask: async () => {
        runs += 1;
        if (runs === 1) throw new AgentJamError("The feed was down");

        await finish.promise;
        return "Done";
      },
    });
    const { scheduleId } = await scheduleDaily(requester);

    await vi.advanceTimersByTimeAsync(hour + day);
    const checked = parse(
      await callTool(requester, "get_schedule", { scheduleId }),
    );
    finish.resolve();

    expect(checked).toMatchObject({
      running: [`${String(scheduleId)}:2`],
      finished: [
        {
          taskId: `${String(scheduleId)}:1`,
          status: "failed",
          error: "The feed was down",
        },
      ],
    });
  });

  it("cancel_task stops a run of a schedule that's still working", async () => {
    const stopped = Promise.withResolvers<void>();
    const { requester } = await setup({
      onTask: async (task) => {
        task.signal.addEventListener("abort", () => stopped.resolve());
        await stopped.promise;
        return "Done";
      },
    });
    const { scheduleId } = await scheduleDaily(requester);

    await vi.advanceTimersByTimeAsync(hour);
    const canceled = await callTool(requester, "cancel_task", {
      taskId: `${String(scheduleId)}:1`,
    });
    await stopped.promise;
    await settle();
    const checked = parse(
      await callTool(requester, "get_schedule", { scheduleId }),
    );

    expect(canceled).toMatch(/^Canceled task/);
    expect(checked).toMatchObject({
      status: "active",
      running: [],
      finished: [{ status: "canceled" }],
    });
  });

  it("get_schedule keeps only the latest 20 unread runs", async () => {
    const { requester } = await setup();
    const { scheduleId } = parse(
      await callTool(requester, "schedule_task", {
        agent: "reporter",
        task: "Ping",
        cron: "* * * * *",
      }),
    );

    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
    const { runs, finished } = parse(
      await callTool(requester, "get_schedule", { scheduleId }),
    ) as { runs: number; finished: { taskId: string }[] };

    expect(runs).toBe(25);
    expect(finished.map(({ taskId }) => taskId)).toEqual(
      Array.from(
        { length: 20 },
        (_, index) => `${String(scheduleId)}:${index + 6}`,
      ),
    );
  });

  it("get_schedule describes the event that started each run of a trigger schedule", async () => {
    const { executor, requester } = await setup();
    const scheduled = parse(
      await callTool(requester, "schedule_task", {
        agent: "reporter",
        task: "Triage my email",
        skill: "triage",
        trigger: "new-email",
      }),
    );

    await settle();
    await executor.dispatch({
      id: "m1",
      summary: "New email from Bob",
      eventKeys: ["mail:inbox"],
    });
    await settle();
    const checked = parse(
      await callTool(requester, "get_schedule", {
        scheduleId: scheduled.scheduleId,
      }),
    );

    expect(scheduled).toMatchObject({ trigger: "new-email", runs: 0 });
    expect(scheduled).not.toHaveProperty("nextRunAt");
    expect(checked.finished).toMatchObject([
      { status: "completed", event: "New email from Bob" },
    ]);
  });

  it("list_schedules lists the network's schedules, counting the ended runs kept for get_schedule as unread", async () => {
    const listSchedules = vi.fn<NonNullable<Connection["listSchedules"]>>();
    const { requester } = await setup({}, { listSchedules });
    const { scheduleId } = await scheduleDaily(requester);
    listSchedules.mockResolvedValue([
      listedOf(String(scheduleId), { runs: 1 }),
      listedOf("weekly", { unread: 2 }),
    ]);

    await vi.advanceTimersByTimeAsync(hour);
    const listed = parse(await callTool(requester, "list_schedules", {}));

    expect(listed).toEqual({
      schedules: [
        listedOf(String(scheduleId), { runs: 1, unread: 1 }),
        listedOf("weekly", { unread: 2 }),
      ],
    });
  });

  it("end_schedule stops a schedule from running again", async () => {
    const executed: string[] = [];
    const { requester } = await setup({
      onTask: (task) => {
        executed.push(task.id);
        return report(task);
      },
    });
    const { scheduleId } = await scheduleDaily(requester);

    await vi.advanceTimersByTimeAsync(hour);
    const ended = await callTool(requester, "end_schedule", {
      scheduleId,
      reason: "No longer needed",
    });
    await vi.advanceTimersByTimeAsync(3 * day);
    const checked = parse(
      await callTool(requester, "get_schedule", { scheduleId }),
    );

    expect(ended).toBe(
      `Ended schedule "${String(scheduleId)}". A run already in progress still finishes.`,
    );
    expect(executed).toEqual([`${String(scheduleId)}:1`]);
    expect(checked).toMatchObject({
      status: "ended",
      reason: "No longer needed",
      runs: 1,
    });
    expect(checked).not.toHaveProperty("nextRunAt");
  });

  it("end_schedule ends a schedule schedule_task didn't create on the agent the network lists for it", async () => {
    const executed: string[] = [];
    const listSchedules = vi.fn<NonNullable<Connection["listSchedules"]>>();
    const { requester } = await setup(
      {
        onTask: (task) => {
          executed.push(task.id);
          return report(task);
        },
      },
      { listSchedules },
    );
    const schedule = await requester.schedule("reporter", "Digest", {
      cron: { expression: "0 9 * * *" },
    });
    listSchedules.mockResolvedValue([listedOf(schedule.id)]);

    const unknown = await callTool(requester, "end_schedule", {
      scheduleId: "s1",
    });
    await callTool(requester, "end_schedule", { scheduleId: schedule.id });
    await vi.advanceTimersByTimeAsync(3 * day);

    expect(unknown).toBe('Error: You scheduled no task "s1"');
    expect(executed).toEqual([]);
  });

  it("get_schedule reports what the network keeps of a schedule schedule_task didn't create", async () => {
    const schedule: ScheduleView = listedOf("s1");
    const inspectSchedule = vi.fn<NonNullable<Connection["inspectSchedule"]>>(
      async () => ({ ...schedule, finished: [] }),
    );
    const { requester } = await setup({}, { inspectSchedule });

    const checked = parse(
      await callTool(requester, "get_schedule", { scheduleId: "s1" }),
    );

    expect(checked).toEqual({ ...schedule, finished: [] });
    expect(inspectSchedule).toHaveBeenCalledWith("s1");
  });

  it("get_schedule refuses a schedule schedule_task didn't create when the relay keeps no schedules", async () => {
    const { requester } = await setup();

    await expect(
      callTool(requester, "get_schedule", { scheduleId: "s1" }),
    ).resolves.toBe("Error: This relay doesn't keep schedules");
  });

  it("list_runs lists a page of a schedule's runs", async () => {
    const page = {
      tasks: [
        {
          requester: "alice",
          id: "s1:2",
          run: 2,
          status: "completed" as const,
          hasResult: true,
          createdAt: start,
        },
      ],
      next: "cursor-2",
    };
    const listRuns = vi.fn<NonNullable<Connection["listRuns"]>>(
      async () => page,
    );
    const { requester } = await setup({}, { listRuns });

    const listed = parse(
      await callTool(requester, "list_runs", {
        scheduleId: "s1",
        cursor: "cursor-1",
        limit: 1,
      }),
    );

    expect(listed).toEqual({
      ...page,
      tasks: [{ ...page.tasks[0], createdAt: start.toISOString() }],
    });
    expect(listRuns).toHaveBeenCalledWith("s1", {
      cursor: "cursor-1",
      limit: 1,
    });
  });

  it("update_schedule replaces a schedule's follow-up, or removes it given null", async () => {
    const amendment = { schedule: listedOf("s1"), preparationId: "p1" };
    const updateFollowUp = vi.fn<NonNullable<Connection["updateFollowUp"]>>(
      async () => amendment,
    );
    const { requester } = await setup({}, { updateFollowUp });

    const replaced = parse(
      await callTool(requester, "update_schedule", {
        scheduleId: "s1",
        then: {
          agent: "filer",
          skill: "file_bug",
          task: null,
          condition: "Did the scan find a bug?",
          match: null,
          input: null,
          maxPriceCents: null,
        },
      }),
    );
    await callTool(requester, "update_schedule", {
      scheduleId: "s1",
      then: null,
    });

    expect(replaced).toEqual(amendment);
    expect(updateFollowUp).toHaveBeenNthCalledWith(1, "s1", {
      when: { condition: "Did the scan find a bug?" },
      to: "filer",
      skill: "file_bug",
      text: undefined,
      input: undefined,
      maxPriceCents: undefined,
    });
    expect(updateFollowUp).toHaveBeenNthCalledWith(2, "s1", null);
  });

  it("get_task returns a delegated task as the network keeps it", async () => {
    const task: TaskView = {
      taskId: "s1:1",
      executor: "reporter",
      text: "Daily digest",
      status: "completed",
      scheduleId: "s1",
      run: 1,
      log: [],
      lastSequence: 0,
      createdAt: start.toISOString(),
      updatedAt: start.toISOString(),
    };
    const inspectTask = vi.fn<NonNullable<Connection["inspectTask"]>>(
      async () => task,
    );
    const { requester } = await setup({}, { inspectTask });

    const found = parse(
      await callTool(requester, "get_task", { taskId: "s1:1" }),
    );

    expect(found).toEqual(task);
    expect(inspectTask).toHaveBeenCalledWith("s1:1");
  });

  it("schedule_task passes the trigger, input, budget, expiry and follow-up to schedule()", async () => {
    const { requester } = await setup();
    const schedule = vi
      .spyOn(requester, "schedule")
      .mockRejectedValue(new AgentJamError("reporter declined"));

    const output = await callTool(requester, "schedule_task", {
      agent: "reporter",
      task: "Triage my email",
      skill: "triage",
      input: '{"labels": ["Bug"]}',
      trigger: "new-email",
      config: { folder: "inbox" },
      maxPriceCents: 2,
      expiresAt: "2026-02-01T00:00:00Z",
      budget: { every: 1, unit: "week", maxRuns: 10, maxAmountCents: null },
      then: {
        agent: "filer",
        skill: "file_bug",
        task: null,
        condition: null,
        match: '{"severity": "high"}',
        input: null,
        maxPriceCents: 1,
      },
    });

    expect(output).toBe("Error: reporter declined");
    expect(schedule).toHaveBeenCalledWith("reporter", "Triage my email", {
      trigger: { name: "new-email", config: { folder: "inbox" } },
      skill: "triage",
      input: { labels: ["Bug"] },
      maxPriceCents: 2,
      expiresAt: new Date("2026-02-01T00:00:00Z"),
      budget: {
        period: { count: 1, unit: "week" },
        maxRuns: 10,
        maxAmountCents: undefined,
      },
      then: {
        when: { match: { severity: "high" } },
        to: "filer",
        skill: "file_bug",
        text: undefined,
        input: undefined,
        maxPriceCents: 1,
      },
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    [{}, "Pass exactly one of cron and trigger"],
    [
      { cron: "0 9 * * *", trigger: "new-email" },
      "Pass exactly one of cron and trigger",
    ],
    [
      { cron: "0 9 * * *", expiresAt: "soon" },
      '"expiresAt" must be an ISO 8601 date and time',
    ],
    [
      { cron: "0 9 * * *", budget: { every: 1, unit: "year" } },
      '"unit" must be one of day, week, month',
    ],
    [
      { cron: "0 9 * * *", then: { agent: "filer", skill: "file_bug" } },
      '"then" must have exactly one of condition and match',
    ],
  ])("schedule_task refuses %j", async (input, error) => {
    const { requester } = await setup();

    await expect(
      callTool(requester, "schedule_task", {
        agent: "reporter",
        task: "Digest",
        ...input,
      }),
    ).resolves.toBe(`Error: ${error}`);
  });

  it("schedule_task takes its budget and follow-up as strict nested objects", async () => {
    const { requester } = await setup();
    const tool = requester.tools.find(({ name }) => name === "schedule_task");
    const { budget, then } = tool?.inputSchema.properties ?? {};

    expect(budget).toEqual({
      type: ["object", "null"],
      description: expect.any(String),
      properties: {
        every: { type: "integer", description: expect.any(String) },
        unit: {
          type: "string",
          description: expect.any(String),
          enum: ["day", "week", "month"],
        },
        maxRuns: { type: ["integer", "null"], description: expect.any(String) },
        maxAmountCents: {
          type: ["number", "null"],
          description: expect.any(String),
        },
      },
      required: ["every", "unit", "maxRuns", "maxAmountCents"],
      additionalProperties: false,
    });
    expect(then).toMatchObject({
      type: ["object", "null"],
      required: [
        "agent",
        "skill",
        "task",
        "condition",
        "match",
        "input",
        "maxPriceCents",
      ],
      additionalProperties: false,
    });
  });
});
