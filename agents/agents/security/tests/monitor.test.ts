import { Workbench } from "@agentjam/lib-harness";
import { useMemoryMongo } from "@agentjam/lib-testing";
import { TaskRejectedError, type Agent } from "@agentjam/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME, MONITOR_SKILL_NAME } from "../src/agent/constants.js";
import { attackSurfaceMonitor } from "../src/agent/skills/attackSurfaceMonitor.js";
import { database } from "../src/database/models.js";
import { MonitorCommands } from "../src/monitors/commands.js";
import { PREVIOUS_SNAPSHOT_FILE_NAME } from "../src/monitors/constants.js";
import { MonitorServices } from "../src/monitors/services.js";
import { POLICY_FILE, PROJECT_DIR } from "../src/sandbox/constants.js";
import { ScopeCommands } from "../src/scope/commands.js";
import {
  connectSecurity,
  createMockModels,
  fakeTask,
  PINNED_ADDRESS,
  stubAssessment,
  type MockModels,
} from "./fakes.js";

const SITE_URL = "https://shop.example.com";

const NO_LOGIN = { requiresLogin: false, reason: "Nothing is signed in to." };

const snapshotOf = (pages: string[]) =>
  JSON.stringify({ version: 1, origin: SITE_URL, pages });

const changesOf = (baseline: boolean, added: string[] = []) =>
  JSON.stringify({
    origin: SITE_URL,
    baseline,
    changes: added.map((item) => ({ area: "pages", change: "added", item })),
  });

const stubMonitor = (runs: { snapshot: string; changes: string }[]) => {
  const enclosure = stubAssessment();
  const queue = [...runs];

  enclosure.on(/^sec monitor/, () => {
    const run = queue.shift();

    if (run === undefined) {
      return {
        exitCode: 2,
        output: "sec: https://shop.example.com gave no page to read",
      };
    }

    enclosure.files.set(`${PROJECT_DIR}/surface-snapshot.json`, run.snapshot);
    enclosure.files.set(`${PROJECT_DIR}/surface-changes.json`, run.changes);

    enclosure.files.set(
      `${PROJECT_DIR}/surface-changes.md`,
      `# Attack surface\n\n${run.changes}`,
    );

    return { output: "Wrote surface-snapshot.json" };
  });

  return enclosure;
};

const runOf = (scheduleId = "schedule-1") => {
  const run = fakeTask("Watch my shop");

  Object.assign(run.task, { scheduleId });

  return run;
};

const DAILY = { expression: "0 6 * * *" };

let models: MockModels;

const scheduleMonitor = (requester: Agent, url = SITE_URL) =>
  requester.schedule(AGENT_NAME, "Watch my shop", {
    skill: MONITOR_SKILL_NAME,
    input: { url },
    cron: DAILY,
  });

useMemoryMongo(database);

describe("Attack Surface Monitor", () => {
  beforeEach(() => {
    models = createMockModels(() => NO_LOGIN);
  });

  it("records the surface on a schedule's first run, from a sandbox held to the website that forwards only reads", async () => {
    const enclosure = stubMonitor([
      { snapshot: snapshotOf(["/"]), changes: changesOf(true) },
    ]);

    const { task, delivered } = runOf();
    const changes = await MonitorServices.watch(task, SITE_URL);
    const policy = JSON.parse(String(enclosure.rootFiles.get(POLICY_FILE)));
    const [, network] = vi.mocked(Workbench.prototype.open).mock.calls[0]!;

    expect(changes).toMatchObject({ baseline: true, changes: [] });
    expect(network).toMatchObject({ allowOut: [PINNED_ADDRESS] });

    expect(policy).toMatchObject({
      origin: SITE_URL,
      address: PINNED_ADDRESS,
      methods: ["GET", "HEAD", "OPTIONS"],
      writeMethods: [],
    });

    expect(
      enclosure.commands.filter((command) => command.startsWith("sec ")),
    ).toEqual(["sec monitor"]);

    expect(
      enclosure.files.has(`${PROJECT_DIR}/${PREVIOUS_SNAPSHOT_FILE_NAME}`),
    ).toBe(false);

    expect(delivered.map(({ name }) => name)).toEqual([
      "surface-changes.md",
      "surface-changes.json",
      "traffic.jsonl",
    ]);

    expect(await MonitorCommands.find("schedule-1")).toMatchObject({
      principal: "owner@example.com",
      origin: SITE_URL,
      snapshot: snapshotOf(["/"]),
    });

    expect(models.model.doGenerateCalls).toHaveLength(0);
  });

  it("hands the next run the previous snapshot, and keeps each schedule's own", async () => {
    const enclosure = stubMonitor([
      { snapshot: snapshotOf(["/"]), changes: changesOf(true) },
      {
        snapshot: snapshotOf(["/", "/beta"]),
        changes: changesOf(false, ["/beta"]),
      },
      { snapshot: snapshotOf(["/"]), changes: changesOf(true) },
    ]);

    await MonitorServices.watch(runOf("schedule-2").task, SITE_URL);

    const second = runOf("schedule-2");
    const changes = await MonitorServices.watch(second.task, SITE_URL);

    expect(changes.changes).toEqual([
      { area: "pages", change: "added", item: "/beta" },
    ]);

    expect(
      enclosure.files.get(`${PROJECT_DIR}/${PREVIOUS_SNAPSHOT_FILE_NAME}`),
    ).toBe(snapshotOf(["/"]));

    expect(enclosure.commands).toContain(
      `sec monitor --previous ${PREVIOUS_SNAPSHOT_FILE_NAME}`,
    );

    expect(second.delivered[0]?.text).toContain("/beta");

    expect(await MonitorCommands.find("schedule-2")).toMatchObject({
      snapshot: snapshotOf(["/", "/beta"]),
    });

    enclosure.files.delete(`${PROJECT_DIR}/${PREVIOUS_SNAPSHOT_FILE_NAME}`);

    const other = await MonitorServices.watch(
      runOf("schedule-3").task,
      SITE_URL,
    );

    expect(other.baseline).toBe(true);

    expect(
      enclosure.files.has(`${PROJECT_DIR}/${PREVIOUS_SNAPSHOT_FILE_NAME}`),
    ).toBe(false);
  });

  it("keeps the previous snapshot when a run fails, and still delivers the audit trail", async () => {
    stubMonitor([{ snapshot: snapshotOf(["/"]), changes: changesOf(true) }]);

    await MonitorServices.watch(runOf("schedule-4").task, SITE_URL);

    const failing = runOf("schedule-4");

    await expect(MonitorServices.watch(failing.task, SITE_URL)).rejects.toThrow(
      /couldn't be compared: sec: https:\/\/shop\.example\.com gave no page to read/,
    );

    expect(await MonitorCommands.find("schedule-4")).toMatchObject({
      snapshot: snapshotOf(["/"]),
    });

    expect(failing.delivered.map(({ name }) => name)).toEqual([
      "traffic.jsonl",
    ]);

    expect(Workbench.prototype.close).toHaveBeenCalledTimes(2);
  });

  it("opens no sandbox for a website that no longer resolves to a public address, or outside a schedule", async () => {
    stubMonitor([]);
    vi.spyOn(ScopeCommands, "resolve").mockResolvedValue(["10.0.0.5"]);

    await expect(MonitorServices.watch(runOf().task, SITE_URL)).rejects.toThrow(
      /public/,
    );

    await expect(
      MonitorServices.watch(fakeTask().task, SITE_URL),
    ).rejects.toThrow(/only watched by a schedule's runs/);

    expect(Workbench.prototype.open).not.toHaveBeenCalled();
  });

  it("only runs as a cron schedule, on a website its sandbox can be held to", async () => {
    const { requester, close } = await connectSecurity(models.modelFor);

    await (await scheduleMonitor(requester)).end();

    await expect(
      requester.propose(AGENT_NAME, "Watch my shop", {
        skill: MONITOR_SKILL_NAME,
        input: { url: SITE_URL },
      }),
    ).rejects.toThrow(/runs only as a cron schedule/);

    for (const url of [
      "http://localhost",
      "http://10.0.0.5",
      "https://shop.example.com:8443",
    ]) {
      await expect(scheduleMonitor(requester, url)).rejects.toThrow(
        TaskRejectedError,
      );
    }

    expect(models.model.doGenerateCalls).toHaveLength(0);

    await close();
  });

  it("takes a schedule when no model's provider has an API key, since its runs call no model", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");

    const { requester, close } = await connectSecurity(models.modelFor);

    const schedule = await scheduleMonitor(requester);

    expect(schedule.id).toEqual(expect.any(String));

    await schedule.end();
    await close();
  });

  it("performs a run with the schedule's website", async () => {
    stubMonitor([{ snapshot: snapshotOf(["/"]), changes: changesOf(true) }]);

    const { task, delivered } = fakeTask("Watch my shop", { url: SITE_URL });

    Object.assign(task, { scheduleId: "schedule-5" });

    await attackSurfaceMonitor.perform!(task, {
      modelFor: models.modelFor,
      loginCheckModel: models.model,
      agent: {} as unknown as Agent,
    });

    expect(delivered[0]?.name).toBe("surface-changes.md");
  });
});
