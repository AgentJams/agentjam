import { describe, expect, it, vi } from "vitest";
import type {
  Connection,
  HistoryPage,
  ListedSchedule,
  ScheduleFollowUp,
  ScheduleReport,
  ScheduleView,
  TaskView,
} from "../src/index.js";
import { AgentJamError, MemoryRelay } from "../src/index.js";
import { card, extendedRelay, join, launch } from "./helpers.js";

type Overseeing = Required<
  Pick<
    Connection,
    | "inspectTask"
    | "inspectSchedule"
    | "listSchedules"
    | "listRuns"
    | "updateFollowUp"
  >
>;

const task: TaskView = {
  taskId: "t1",
  executor: "scanner",
  text: "Scan the repo",
  status: "working",
  log: [],
  lastSequence: 0,
  createdAt: "2026-01-05T08:00:00.000Z",
  updatedAt: "2026-01-05T08:00:00.000Z",
};

const schedule: ScheduleView = {
  scheduleId: "s1",
  executor: "scanner",
  text: "Scan the repo",
  cadence: { kind: "trigger", trigger: "push", config: { branch: "main" } },
  status: "active",
  runs: 2,
  upcoming: [],
  createdAt: "2026-01-05T08:00:00.000Z",
};

const report: ScheduleReport = { ...schedule, finished: [task] };

const listed: ListedSchedule = { ...schedule, unread: 1 };

const runs: HistoryPage = {
  tasks: [
    {
      requester: "alice",
      id: "s1:2",
      run: 2,
      status: "completed",
      hasResult: true,
      createdAt: new Date("2026-01-05T09:00:00Z"),
    },
  ],
  next: "cursor-2",
};

const then: ScheduleFollowUp = {
  when: { condition: "it found a security issue" },
  to: "notifier",
  skill: "notify",
};

const constructOverseeing = (): Overseeing => ({
  inspectTask: vi.fn<Overseeing["inspectTask"]>(async () => task),
  inspectSchedule: vi.fn<Overseeing["inspectSchedule"]>(async () => report),
  listSchedules: vi.fn<Overseeing["listSchedules"]>(async () => [listed]),
  listRuns: vi.fn<Overseeing["listRuns"]>(async () => runs),
  updateFollowUp: vi.fn<Overseeing["updateFollowUp"]>(async () => ({
    schedule,
    preparationId: "p1",
  })),
});

const launchOverseer = async (methods: Overseeing) =>
  launch({ name: "alice", network: extendedRelay(new MemoryRelay(), methods) });

describe("overseeing delegated work", () => {
  it("reports a delegated task as the relay keeps it", async () => {
    const methods = constructOverseeing();
    const alice = await launchOverseer(methods);

    await expect(alice.inspectTask("t1")).resolves.toEqual(task);

    expect(methods.inspectTask).toHaveBeenCalledWith("t1");
  });

  it("reports a schedule with its newly finished runs", async () => {
    const methods = constructOverseeing();
    const alice = await launchOverseer(methods);

    await expect(alice.inspectSchedule("s1")).resolves.toEqual(report);

    expect(methods.inspectSchedule).toHaveBeenCalledWith("s1");
  });

  it("lists the schedules this agent requested", async () => {
    const alice = await launchOverseer(constructOverseeing());

    await expect(alice.listSchedules()).resolves.toEqual([listed]);
  });

  it("lists a schedule's runs, from the newest page by default", async () => {
    const methods = constructOverseeing();
    const alice = await launchOverseer(methods);

    await expect(alice.listRuns("s1")).resolves.toEqual(runs);
    await alice.listRuns("s1", { cursor: "cursor-2", limit: 5 });

    expect(methods.listRuns).toHaveBeenNthCalledWith(1, "s1", {});
    expect(methods.listRuns).toHaveBeenNthCalledWith(2, "s1", {
      cursor: "cursor-2",
      limit: 5,
    });
  });

  it("replaces or removes a schedule's follow-up", async () => {
    const methods = constructOverseeing();
    const alice = await launchOverseer(methods);

    await expect(alice.updateFollowUp("s1", then)).resolves.toEqual({
      schedule,
      preparationId: "p1",
    });
    await alice.updateFollowUp("s1", null);

    expect(methods.updateFollowUp).toHaveBeenNthCalledWith(1, "s1", then);
    expect(methods.updateFollowUp).toHaveBeenNthCalledWith(2, "s1", null);
  });

  it("cancels a task it holds no handle for through the executor the relay names", async () => {
    const relay = new MemoryRelay();
    const { connection, inbox } = await join(relay, card("scanner"));
    const alice = await launch({
      name: "alice",
      network: extendedRelay(relay, constructOverseeing()),
    });

    await alice.cancelTask("t1", "Not needed anymore");
    await connection.close();

    expect(inbox).toMatchObject([
      {
        type: "task.cancel",
        from: "alice",
        taskId: "t1",
        reason: "Not needed anymore",
      },
    ]);
  });

  it("leaves a task it holds no handle for alone once it ended", async () => {
    const relay = new MemoryRelay();
    const { connection, inbox } = await join(relay, card("scanner"));
    const methods = constructOverseeing();
    methods.inspectTask = vi.fn<Overseeing["inspectTask"]>(async () => ({
      ...task,
      status: "completed",
    }));
    const alice = await launch({
      name: "alice",
      network: extendedRelay(relay, methods),
    });

    await alice.cancelTask("t1");
    await connection.close();

    expect(inbox).toEqual([]);
  });

  it("throws when the relay keeps no tasks or schedules", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });

    await expect(alice.inspectTask("t1")).rejects.toEqual(
      new AgentJamError("This relay doesn't keep tasks"),
    );
    await expect(alice.cancelTask("t1")).rejects.toEqual(
      new AgentJamError("This relay doesn't keep tasks"),
    );
    await expect(alice.inspectSchedule("s1")).rejects.toEqual(
      new AgentJamError("This relay doesn't keep schedules"),
    );
    await expect(alice.listSchedules()).rejects.toEqual(
      new AgentJamError("This relay doesn't keep schedules"),
    );
    await expect(alice.listRuns("s1")).rejects.toEqual(
      new AgentJamError("This relay doesn't keep schedules"),
    );
    await expect(alice.updateFollowUp("s1", null)).rejects.toEqual(
      new AgentJamError("This relay doesn't keep schedules"),
    );
  });
});
