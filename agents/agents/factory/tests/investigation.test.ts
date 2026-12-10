import { Workbench, type Skill } from "@agentjam/lib-harness";
import { constructFakeStep, stubSandbox } from "@agentjam/lib-testing";
import type { IncomingTask, RemoteFile } from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CODER_EVIDENCE_DIR } from "../src/coder/constants.js";
import { EVIDENCE_BUDGET } from "../src/investigation/constants.js";
import { InvestigationServices } from "../src/investigation/services.js";
import type {
  Hypothesis,
  InvestigationAdapters,
} from "../src/investigation/types.js";
import type { LogAdapter } from "../src/logs/types.js";
import { WORKSPACE_LAYOUT } from "../src/sandbox/constants.js";
import {
  attachedFile,
  promptText,
  reviewStep,
  scriptedModel,
  toolCallStep,
  type ModelStep,
} from "./fakes.js";

const INCIDENT_ID = "incident-1";

const PROBLEM = "## Alert\n\nCheckout p99 latency high since 05:24.";

const LOG_LINE = "TypeError: Cannot read properties of undefined";

const QUERY = "obs correlate --onset 2026-11-18T05:21:00Z";

const QUERY_OUTPUT = "checkout@4.2.1 was deployed 3m before the onset";

const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

const RELEASE: Hypothesis = {
  id: "h1",
  statement: "The errors follow the release checkout@4.2.1.",
  status: "supported",
  query: QUERY,
  result: "The release went out three minutes before the first error.",
};

const TRAFFIC: Hypothesis = {
  id: "h2",
  statement: "A traffic spike overloaded checkout.",
  status: "refuted",
  query: "obs timeline --bucket 60",
  result: "Requests stayed at three a minute throughout.",
};

const SKILL: Skill = {
  name: "log-analysis",
  description: "How to read logs with DuckDB.",
  body: "# Log analysis\n\nCount before you read.",
  files: [],
};

const projectFile = (path: string) => `${WORKSPACE_LAYOUT.project}/${path}`;

const ledger = (...hypotheses: Hypothesis[]) =>
  toolCallStep("write", {
    path: "evidence/hypotheses.json",
    content: JSON.stringify({ hypotheses }),
  });

const finish = (rootCause: string | null) =>
  toolCallStep("finish", {
    summary: "Errors began at 05:21, three minutes after checkout@4.2.1.",
    rootCause,
  });

const fakeTask = () => ({
  id: "task-1",
  chain: { root: "task-1" },
  signal: new AbortController().signal,
  update: vi.fn(async () => {}),
  deliver: vi.fn(async () => {}),
  step: constructFakeStep([]),
  incrementCost: vi.fn(),
});

const fakeLogs = () =>
  ({
    search: vi.fn(async () => [
      {
        timestamp: new Date("2026-11-18T05:21:05.000Z"),
        level: "error",
        message: LOG_LINE,
        attributes: {},
      },
    ]),
  }) satisfies LogAdapter;

const openSandbox = () => {
  const sandbox = stubSandbox();

  sandbox.on(/^obs correlate/, () => ({ output: QUERY_OUTPUT }));
  sandbox.on(/^obs timeline/, () => ({ output: "05:21 3 lines" }));
  sandbox.on(/^broken/, () => ({ exitCode: 1, output: "no such file" }));

  sandbox.on(/python -m zipfile/, () => {
    sandbox.files.set(projectFile("evidence.zip"), ZIP);
  });

  return sandbox;
};

const scripted = (...steps: ModelStep[]) => scriptedModel(steps);

const PASSES = reviewStep({ h1: undefined });

const REJECTS = reviewStep({ h1: "The output names no release." });

const investigate = async (
  model: MockLanguageModelV4,
  adapters: InvestigationAdapters = { logs: { splunk: fakeLogs() } },
  reviewer: MockLanguageModelV4 = scripted(PASSES, PASSES, PASSES, PASSES),
) => {
  const task = fakeTask();

  const evidence = await InvestigationServices.gatherEvidence(
    model,
    task as unknown as IncomingTask,
    adapters,
    PROBLEM,
    { incident: INCIDENT_ID, skills: [SKILL], reviewer },
  );

  return { evidence, task, reviewer };
};

const investigateTask = (
  task: object,
  model: MockLanguageModelV4,
  files: RemoteFile[] = [],
) =>
  InvestigationServices.gatherEvidence(
    model,
    task as unknown as IncomingTask,
    { logs: { splunk: fakeLogs() } },
    PROBLEM,
    { incident: INCIDENT_ID, reviewer: scripted(PASSES, PASSES), files },
  );

beforeEach(() => {
  vi.stubEnv("E2B_API_KEY", "e2b-test-key");
});

describe("InvestigationServices.gatherEvidence", () => {
  it("investigates in an offline sandbox, and hands in the root cause its ledger's query shows", async () => {
    const sandbox = openSandbox();

    const model = scripted(
      toolCallStep("searchLogs", {
        provider: "splunk",
        name: "errors",
        query: "error",
      }),
      ledger(RELEASE, TRAFFIC),
      finish("h1"),
    );

    const { evidence, task } = await investigate(model);

    expect(evidence).toEqual({
      summary: "Errors began at 05:21, three minutes after checkout@4.2.1.",
      forced: false,
      reviewed: true,
      archive: ZIP,
      rootCause: {
        statement: RELEASE.statement,
        query: QUERY,
        output: QUERY_OUTPUT,
      },
      hypotheses: [
        { ...RELEASE, output: QUERY_OUTPUT },
        { ...TRAFFIC, output: "05:21 3 lines" },
      ],
    });

    expect(Workbench.prototype.open).toHaveBeenCalledExactlyOnceWith(
      "task-1",
      undefined,
      expect.objectContaining({
        chain: "task-1",
        tags: { kind: "evidence", incident: INCIDENT_ID },
      }),
    );

    expect(Workbench.prototype.close).toHaveBeenCalledOnce();
    expect(task.incrementCost).toHaveBeenCalled();

    expect(sandbox.files.get(projectFile("evidence/problem.md"))).toBe(PROBLEM);

    expect(
      sandbox.files.get(projectFile("evidence/logs/errors.jsonl")),
    ).toContain(LOG_LINE);

    expect(sandbox.files.get(projectFile("evidence/queries/h1.txt"))).toBe(
      `$ ${QUERY}\n${QUERY_OUTPUT}\n[exit code 0]\n`,
    );

    expect(sandbox.files.get(projectFile("evidence/summary.md"))).toContain(
      RELEASE.statement,
    );

    expect(
      sandbox.files.has(`${WORKSPACE_LAYOUT.skills}/log-analysis/SKILL.md`),
    ).toBe(true);

    expect(sandbox.commands.at(-1)).toBe(
      "rm -f evidence.zip && cd evidence && python -m zipfile -c ../evidence.zip ./*",
    );

    const [first, second] = model.doGenerateCalls;

    expect(first?.tools?.map(({ name }) => name)).toEqual([
      "bash",
      "write",
      "edit",
      "view",
      "readSkill",
      "searchLogs",
      "finish",
    ]);

    expect(promptText(first!)).toContain("evidence/hypotheses.json");
    expect(promptText(first!)).toContain("log-analysis: How to read logs");
    expect(promptText(second!)).toContain('\\"rows\\":1');
    expect(promptText(second!)).not.toContain(LOG_LINE.repeat(2));
  });

  it("delivers the files the model put in its outputs, which evidence.zip leaves out", async () => {
    const sandbox = openSandbox();
    const model = scripted(ledger(RELEASE), finish("h1"));
    const { outputs } = WORKSPACE_LAYOUT;

    sandbox.files.set(`${outputs}/error-rate.png`, new Uint8Array([1, 2]));

    const { task } = await investigate(model);

    expect(task.deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        options: expect.objectContaining({ key: "output-error-rate.png" }),
      }),
    );

    expect(promptText(model.doGenerateCalls[0]!)).toContain(
      `Anything you write to ${outputs}/ is delivered`,
    );
  });

  it("copies the requester's files beside the case, outside evidence.zip, and lists them in the opening", async () => {
    const sandbox = openSandbox();
    const model = scripted(ledger(RELEASE), finish("h1"));

    await investigateTask(fakeTask(), model, [
      attachedFile(LOG_LINE, "checkout.log"),
    ]);

    const [first] = model.doGenerateCalls;

    expect(sandbox.files.has(`${WORKSPACE_LAYOUT.uploads}/checkout.log`)).toBe(
      true,
    );

    expect(promptText(first!)).toContain("../uploads/checkout.log");
    expect(promptText(first!)).not.toContain("already holds the evidence");

    expect(sandbox.commands.at(-1)).toBe(
      "rm -f evidence.zip && cd evidence && python -m zipfile -c ../evidence.zip ./*",
    );
  });

  it("takes over the evidence sandbox the task it follows up on kept for the same incident, and keeps it again", async () => {
    const sandbox = openSandbox();
    const model = scripted(ledger(RELEASE), finish("h1"));

    const adopt = vi
      .mocked(Workbench.prototype.adopt)
      .mockResolvedValue({ ...sandbox.workspace, keepable: true });

    const keep = vi.spyOn(Workbench.prototype, "keep").mockResolvedValue(true);

    await investigateTask(
      { ...fakeTask(), previous: { id: "earlier-task" } },
      model,
    );

    const [first] = model.doGenerateCalls;

    expect(adopt).toHaveBeenCalledExactlyOnceWith(
      "task-1",
      "earlier-task",
      "task-1",
      expect.objectContaining({
        tags: { kind: "evidence", incident: INCIDENT_ID },
      }),
    );

    expect(promptText(first!)).toContain("already holds the evidence");
    expect(Workbench.prototype.open).not.toHaveBeenCalled();
    expect(keep).toHaveBeenCalledOnce();
    expect(Workbench.prototype.close).not.toHaveBeenCalled();
  });

  it("closes a scheduled run's evidence sandbox rather than keeping it", async () => {
    const sandbox = openSandbox();
    const model = scripted(ledger(RELEASE), finish("h1"));

    vi.mocked(Workbench.prototype.open).mockResolvedValue({
      ...sandbox.workspace,
      keepable: true,
    });

    const keep = vi.spyOn(Workbench.prototype, "keep");

    await investigateTask({ ...fakeTask(), scheduleId: "schedule-1" }, model);

    expect(Workbench.prototype.open).toHaveBeenCalledWith(
      "task-1",
      undefined,
      expect.objectContaining({ chain: undefined }),
    );

    expect(keep).not.toHaveBeenCalled();
    expect(Workbench.prototype.close).toHaveBeenCalledOnce();
  });

  it("hands the coder the archive as evidence.zip, and only the findings as text", async () => {
    openSandbox();

    const { evidence } = await investigate(
      scripted(ledger(RELEASE, TRAFFIC), finish("h1")),
    );

    const [attached, ...others] = InvestigationServices.attachments(evidence);

    expect(others).toEqual([]);

    expect(attached?.options).toEqual({
      name: "evidence.zip",
      mimeType: "application/zip",
    });

    expect(
      new Uint8Array(await (attached!.content as File).arrayBuffer()),
    ).toEqual(ZIP);

    expect(InvestigationServices.attachments(undefined)).toEqual([]);

    expect(
      InvestigationServices.attachments({ ...evidence!, archive: undefined }),
    ).toEqual([]);

    const section = InvestigationServices.evidenceSection(evidence!);

    expect(section).toContain(RELEASE.statement);
    expect(section).toContain(`\`${QUERY}\``);
    expect(section).toContain(QUERY_OUTPUT);

    expect(section).toContain(
      "h2 [refuted] A traffic spike overloaded checkout.",
    );

    expect(section).toContain(`${CODER_EVIDENCE_DIR}/`);
    expect(section).not.toContain(LOG_LINE);
  });

  it("refuses a root cause that no supported hypothesis's query shows", async () => {
    openSandbox();

    const model = scripted(
      ledger({ ...RELEASE, query: null }),
      finish("h1"),
      ledger({ ...RELEASE, status: "untested", query: null }),
      finish("h1"),
      finish("h3"),
      finish(null),
    );

    const { evidence } = await investigate(model);
    const calls = model.doGenerateCalls.map(promptText);

    expect(calls[2]).toContain(
      "These hypotheses are called supported or refuted without a query that shows it: h1.",
    );

    expect(calls[2]).toContain("finish can be refused 2 more times");

    expect(calls[4]).toContain(
      "Hypothesis h1 is untested, so it can't be the root cause.",
    );

    expect(calls[5]).toContain(
      "No hypothesis in evidence/hypotheses.json has the id h3.",
    );

    expect(evidence).toMatchObject({ forced: false, rootCause: undefined });

    expect(evidence?.hypotheses).toEqual([
      { ...RELEASE, status: "untested", query: null },
    ]);
  });

  it("refuses a finish without a ledger or with a query that fails, and drops the root cause when the finish is forced", async () => {
    const sandbox = openSandbox();

    const model = scripted(
      finish(null),
      ledger({ ...RELEASE, query: "broken --flag" }),
      finish("h1"),
      finish("h1"),
      finish("h1"),
    );

    const { evidence } = await investigate(model);
    const calls = model.doGenerateCalls.map(promptText);

    expect(calls[1]).toContain("evidence/hypotheses.json doesn't exist.");

    expect(calls[3]).toContain(
      "These hypotheses' queries failed or printed nothing when they were run again",
    );

    expect(model.doGenerateCalls).toHaveLength(5);

    expect(evidence).toMatchObject({
      forced: true,
      rootCause: undefined,
      archive: ZIP,
    });

    expect(evidence?.hypotheses).toEqual([
      {
        ...RELEASE,
        query: "broken --flag",
        status: "untested",
        output: undefined,
      },
    ]);

    expect(sandbox.files.get(projectFile("evidence/queries/h1.txt"))).toBe(
      "$ broken --flag\nno such file\n[exit code 1]\n",
    );

    expect(sandbox.files.get(projectFile("evidence/summary.md"))).toContain(
      "The evidence supports no root cause.",
    );
  });

  it("has a reviewer who sees only each supported hypothesis and its query's output reject the ones the output doesn't support", async () => {
    openSandbox();

    const model = scripted(
      ledger(RELEASE, TRAFFIC),
      finish("h1"),
      finish("h1"),
    );

    const { evidence, reviewer } = await investigate(
      model,
      undefined,
      scripted(REJECTS, PASSES),
    );

    const [review, ...otherReviews] = reviewer.doGenerateCalls;
    const shown = promptText(review!);

    expect(otherReviews).toHaveLength(1);
    expect(review?.tools ?? []).toEqual([]);
    expect(shown).toContain(RELEASE.statement);
    expect(shown).toContain(QUERY_OUTPUT);
    expect(shown).not.toContain(QUERY);
    expect(shown).not.toContain(RELEASE.result);
    expect(shown).not.toContain(TRAFFIC.statement);
    expect(shown).not.toContain("Checkout p99 latency");

    expect(promptText(model.doGenerateCalls[2]!)).toContain(
      "found the output not to support these: h1 (The output names the release and the onset. " +
        "The output names no release.)",
    );

    expect(promptText(model.doGenerateCalls[2]!)).toContain(
      "finish can be refused 2 more times",
    );

    expect(evidence).toMatchObject({
      forced: false,
      reviewed: true,
      rootCause: { statement: RELEASE.statement, output: QUERY_OUTPUT },
    });
  });

  it("drops a root cause the reviewer still rejects once the finish is forced, and keeps the queries' verdict when the review can't run", async () => {
    const sandbox = openSandbox();

    const rejected = await investigate(
      scripted(
        ledger(RELEASE),
        finish("h1"),
        finish("h1"),
        finish("h1"),
        finish("h1"),
      ),
      undefined,
      scripted(REJECTS, REJECTS, REJECTS, REJECTS),
    );

    expect(rejected.evidence).toMatchObject({
      forced: true,
      reviewed: true,
      rootCause: undefined,
      hypotheses: [
        {
          id: "h1",
          status: "untested",
          rejection:
            "The output names the release and the onset. The output names no release.",
        },
      ],
    });

    expect(sandbox.files.get(projectFile("evidence/summary.md"))).toContain(
      "Rejected by the blind review: The output names the release",
    );

    vi.spyOn(console, "error").mockImplementation(() => {});

    const unreviewed = await investigate(
      scripted(ledger(RELEASE), finish("h1")),
      undefined,
      scripted(),
    );

    expect(unreviewed.evidence).toMatchObject({
      forced: false,
      reviewed: false,
      rootCause: { statement: RELEASE.statement },
    });

    expect(
      InvestigationServices.evidenceSection(unreviewed.evidence!),
    ).toContain("The blind review of this hypothesis couldn't be run");
  });

  it("stops a model that never hands in once its time is up, and hands in what it has", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-11-18T06:00:00Z"),
    });

    const sandbox = openSandbox();
    const started = Date.now();
    let calls = 0;

    const model = new MockLanguageModelV4({
      modelId: "gpt-6-luna",
      doGenerate: async () => {
        calls += 1;
        vi.setSystemTime(started + calls * 6 * 60_000);

        return toolCallStep("bash", { command: "ls", timeoutSeconds: null });
      },
    });

    const { evidence } = await investigate(model);

    vi.useRealTimers();

    expect(EVIDENCE_BUDGET.ceilingMs).toBe(15 * 60_000);
    expect(calls).toBe(3);

    expect(sandbox.commands.filter((command) => command === "ls")).toHaveLength(
      2,
    );

    expect(promptText(model.doGenerateCalls[2]!)).toContain(
      "past the target, wrap up",
    );

    expect(evidence).toMatchObject({
      forced: true,
      rootCause: undefined,
      hypotheses: [],
      archive: ZIP,
    });

    expect(evidence?.summary).toContain(
      "stopped before it wrote its findings up",
    );
  });

  it("returns nothing without a connected provider or a configured sandbox", async () => {
    stubSandbox();

    const model = scripted(finish(null));
    const unconnected = await investigate(model, {});

    expect(unconnected.evidence).toBeUndefined();

    vi.stubEnv("E2B_API_KEY", "");

    const unconfigured = await investigate(model);

    expect(unconfigured.evidence).toBeUndefined();

    expect(unconfigured.task.update).toHaveBeenCalledWith(
      "Skipping the connected logs and telemetry, since the evidence sandbox isn't configured.",
    );

    expect(Workbench.prototype.open).not.toHaveBeenCalled();
    expect(model.doGenerateCalls).toHaveLength(0);
  });
});
