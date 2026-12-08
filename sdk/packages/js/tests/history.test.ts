import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Connection,
  HistoryPage,
  IncomingTask,
  PastTask,
  Skill,
  TaskRecap,
  TaskRecapRef,
  TriggerEvent,
} from "../src/index.js";
import { accept, AgentJamError, MemoryRelay, reject } from "../src/index.js";
import { launch, sleep, startFirstRunsRightAway } from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const page: HistoryPage = {
  tasks: [
    {
      requester: "alice",
      id: "logo-1",
      skill: "logo",
      status: "completed",
      hasResult: true,
      createdAt: new Date("2026-01-05T08:00:00Z"),
      endedAt: new Date("2026-01-05T08:01:00Z"),
    },
  ],
  next: "cursor-2",
};

const recap: TaskRecapRef = {
  taskId: "logo-1",
  requester: "alice",
  text: "Logo",
  skill: "logo",
  status: "completed",
  updates: [],
  artifacts: [{ artifactId: "a1", kind: "text", text: "Design for alice" }],
  history: [],
  createdAt: "2026-01-05T08:00:00.000Z",
  endedAt: "2026-01-05T08:01:00.000Z",
};

const pastRun = (id: string, status: PastTask["status"]): PastTask => ({
  requester: "alice",
  id,
  status,
  hasResult: status === "completed",
  createdAt: new Date("2026-01-05T08:00:00Z"),
});

const logo: Skill = { name: "logo", description: "Designs a logo" };

const icon: Skill = { name: "icon", description: "Designs an icon" };

/** A "watch" skill whose "new-post" trigger adds each schedule's fire function to `fires`. */
const watchFeed = (
  fires: ((event: TriggerEvent) => Promise<void>)[],
): Skill => ({
  name: "watch",
  description: "Reports new posts",
  triggers: {
    "new-post": {
      description: "Fires for each new post",
      config: { type: "object" },
      onScheduleActive: (_schedule, { fire }) => {
        fires.push(fire);

        return { stop: () => {} };
      },
    },
  },
});

/** Has `requester` propose a logo to "designer" and resolves with the task's id once it completes. */
const designLogo = async (
  requester: Awaited<ReturnType<typeof launch>>,
  text: string,
) => {
  const task = await requester.propose("designer", text, { skill: "logo" });
  await task.result();

  return task.id;
};

/** Has "reporter" run one task from alice on `network`, `scheduled` daily or not, and resolves with its `lastRun()`. */
const recallLastRun = async (network: ScriptedRelay, scheduled: boolean) => {
  const recalled = Promise.withResolvers<TaskRecap | undefined>();
  await launch({
    name: "reporter",
    network,
    onTask: async (task: IncomingTask) => {
      recalled.resolve(await task.lastRun());
    },
  });

  const alice = await launch({ name: "alice", network });
  if (!scheduled) {
    await (await alice.propose("reporter", "Weekly digest")).result();

    return recalled.promise;
  }

  const schedule = await alice.schedule("reporter", "Daily digest", {
    cron: { expression: "0 9 * * *" },
  });
  const found = await recalled.promise;
  await sleep(10);
  await schedule.end();

  return found;
};

beforeEach(async () => {
  await startFirstRunsRightAway();
});

describe("listHistory", () => {
  it("lists the relay's page of the tasks before this one, for recallTask() to recap", async () => {
    const network = new ScriptedRelay();
    const history = vi.fn<NonNullable<Connection["history"]>>(async () => page);
    network.history = history;
    network.recall = async () => recap;
    const listed = Promise.withResolvers<[HistoryPage, TaskRecap]>();
    await launch({
      name: "designer",
      network,
      onTask: async (task, agent) => {
        const found = await task.listHistory({ limit: 1 });
        const [past] = found.tasks;
        const recalled = await agent.recallTask({
          requester: past!.requester,
          taskId: past!.id,
        });

        listed.resolve([found, recalled]);
      },
    });

    const alice = await launch({ name: "alice", network });
    const task = await alice.propose("designer", "List logos");
    await task.result();
    const [found, recalled] = await listed.promise;

    expect(history).toHaveBeenCalledWith(
      { requester: "alice", taskId: task.id },
      { limit: 1 },
    );
    expect(found).toEqual(page);
    expect(recalled).toMatchObject({
      id: "logo-1",
      artifacts: [{ type: "text", text: "Design for alice" }],
      endedAt: new Date("2026-01-05T08:01:00.000Z"),
    });
  });
});

describe("history on a MemoryRelay", () => {
  it("lists the ended one-offs of the task's skill for the same human, newest first, for recallTask() to recap", async () => {
    const network = new MemoryRelay();
    const listed = Promise.withResolvers<[HistoryPage, TaskRecap]>();
    await launch({
      name: "designer",
      network,
      skills: [logo, icon],
      onProposal: (proposal) =>
        proposal.text === "Rejected" ? reject("Busy") : accept(),
      onTask: async (task, agent) => {
        if (task.text !== "Latest") return `Design for ${task.text}`;

        const found = await task.listHistory();
        const [past] = found.tasks;
        const recalled = await agent.recallTask({
          requester: past!.requester,
          taskId: past!.id,
        });
        listed.resolve([found, recalled]);

        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network });
    const bob = await launch({ name: "bob", network });
    const first = await designLogo(alice, "First");
    const second = await designLogo(alice, "Second");
    await designLogo(bob, "Bob's");
    await (await alice.propose("designer", "Icon", { skill: "icon" })).result();
    await alice
      .propose("designer", "Rejected", { skill: "logo" })
      .catch(() => {});
    const latest = await alice.propose("designer", "Latest", { skill: "logo" });
    await latest.result();
    const [found, recalled] = await listed.promise;

    expect(found).toEqual({
      tasks: [second, first].map((id) =>
        expect.objectContaining({
          requester: "alice",
          id,
          skill: "logo",
          status: "completed",
          hasResult: true,
        }),
      ),
    });
    expect(recalled).toMatchObject({
      id: second,
      artifacts: [{ type: "text", text: "Design for Second" }],
    });
  });

  it("lists the ended runs of the task's schedule, which lastRun() recaps", async () => {
    const network = new MemoryRelay();
    const fires: ((event: TriggerEvent) => Promise<void>)[] = [];
    const found = Promise.withResolvers<[HistoryPage, TaskRecap | undefined]>();
    await launch({
      name: "reporter",
      network,
      skills: [watchFeed(fires)],
      onTask: async (task) => {
        if (task.run !== 3) return `Report ${task.run}`;

        found.resolve([await task.listHistory(), await task.lastRun()]);
        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network });
    const schedule = await alice.schedule("reporter", "Report new posts", {
      skill: "watch",
      trigger: { name: "new-post", config: {} },
    });
    await vi.waitFor(() => expect(fires).toHaveLength(1));
    for (const id of ["p1", "p2", "p3"]) {
      await fires[0]!({ id, summary: `Post ${id}` });
      await sleep(10);
    }
    const [history, last] = await found.promise;
    await schedule.end();

    expect(history.tasks.map(({ run, status }) => ({ run, status }))).toEqual([
      { run: 2, status: "completed" },
      { run: 1, status: "completed" },
    ]);
    expect(last).toMatchObject({
      artifacts: [{ type: "text", text: "Report 2" }],
    });
  });

  it("pages through the history with the cursor of each page", async () => {
    const network = new MemoryRelay();
    const pages = Promise.withResolvers<[HistoryPage, HistoryPage]>();
    await launch({
      name: "designer",
      network,
      skills: [logo],
      onTask: async (task) => {
        if (task.text !== "Latest") return "Design";

        const first = await task.listHistory({ limit: 1 });
        const second = await task.listHistory({
          cursor: first.next!,
          limit: 1,
        });
        pages.resolve([first, second]);

        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network });
    const older = await designLogo(alice, "Older");
    const newer = await designLogo(alice, "Newer");
    await designLogo(alice, "Latest");
    const [first, second] = await pages.promise;

    expect(first.tasks.map(({ id }) => id)).toEqual([newer]);
    expect(first.next).toBeDefined();
    expect(second.tasks.map(({ id }) => id)).toEqual([older]);
    expect(second.next).toBeUndefined();
  });

  it("refuses to recall a task the agent didn't run", async () => {
    const network = new MemoryRelay();
    await launch({
      name: "designer",
      network,
      skills: [logo],
      onTask: () => "Design",
    });
    const alice = await launch({ name: "alice", network });
    const intruder = await launch({ name: "intruder", network });
    const taskId = await designLogo(alice, "Logo");

    await expect(
      intruder.recallTask({ requester: "alice", taskId }),
    ).rejects.toThrow(
      new AgentJamError(`"intruder" didn't run task "${taskId}" for "alice"`),
    );
  });
});

describe("lastRun", () => {
  it("recaps the schedule's most recent completed run, paging past the ones that didn't complete", async () => {
    const network = new ScriptedRelay();
    const history = vi.fn<NonNullable<Connection["history"]>>(
      async (_anchor, { cursor }) =>
        cursor === undefined
          ? { tasks: [pastRun("run-3", "failed")], next: "cursor-2" }
          : { tasks: [pastRun("run-2", "completed")] },
    );
    const recall = vi.fn<NonNullable<Connection["recall"]>>(async () => ({
      ...recap,
      taskId: "run-2",
    }));
    network.history = history;
    network.recall = recall;

    const last = await recallLastRun(network, true);

    expect(last).toMatchObject({ id: "run-2", status: "completed" });
    expect(history.mock.calls.map(([, query]) => query)).toEqual([
      { limit: 100 },
      { cursor: "cursor-2", limit: 100 },
    ]);
    expect(recall).toHaveBeenCalledWith({
      requester: "alice",
      taskId: "run-2",
    });
  });

  it("is undefined when no earlier run completed", async () => {
    const network = new ScriptedRelay();
    network.history = async () => ({ tasks: [pastRun("run-1", "failed")] });

    await expect(recallLastRun(network, true)).resolves.toBeUndefined();
  });

  it("is undefined for a task that isn't a schedule's run, without listing history", async () => {
    const network = new ScriptedRelay();
    const history = vi.fn<NonNullable<Connection["history"]>>(async () => page);
    network.history = history;

    await expect(recallLastRun(network, false)).resolves.toBeUndefined();
    expect(history).not.toHaveBeenCalled();
  });
});
