import {
  clockNote as harnessClockNote,
  refusalsNote as harnessRefusalsNote,
  type Budget,
} from "@agentjam/lib-harness";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANSWER_FILE_PATH,
  MAX_FINISH_REFUSALS,
  PLAN_FILE_PATH,
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_DESCRIPTIONS_DIRECTORY,
  PULL_REQUESTS_FILE_PATH,
  REVIEWER_BUDGET,
  RUN_BUDGETS,
} from "../src/pi/constants.js";
import { PiServices } from "../src/pi/services.js";
import {
  gateFileSchema,
  type GateOptions as HostGateOptions,
} from "../src/pi/types.js";
import { constructManifestRules } from "../src/pi/utils.js";
import {
  ACCEPTANCE_FILE_PATH,
  CHANGES_DIRECTORY,
  TASK_DIRECTORY,
} from "../src/task/constants.js";
import {
  CALLS_ALLOWED_PAST_CEILING,
  CHANGE_MESSAGE_TYPE,
  DESCRIPTION_REFUSAL_FILE,
  DEV_SUBCOMMANDS,
  GATE_FILE,
  GATE_FLAG,
} from "../template/extension/constants.js";
import gate from "../template/extension/gate.js";
import type {
  BeforeSettleEvent,
  CommandResult,
  GateOptions,
  ManifestRules,
  PiApi,
  PiContext,
  SettleProposal,
  TextContent,
  ToolCallBlock,
  ToolResultPatch,
  TurnEndEvent,
} from "../template/extension/types.js";
import {
  acceptanceFlaws,
  clockNote,
  devInvocations,
  ledgerProblem,
  manifestFlaws,
  outputsProblem,
  parseOptions,
  planFlaws,
  refusalsNote,
  tracksOwnDev,
} from "../template/extension/utils.js";
import { DEV_DIRECTORY, HAS_PYTHON } from "./scripts.js";

const PASSED: CommandResult = {
  code: 0,
  stdout: "dev check: passed",
  stderr: "",
  killed: false,
};

const FAILED: CommandResult = {
  code: 1,
  stdout: "test in .: failed\ndev check: FAILED",
  stderr: "",
  killed: false,
};

const ANCHOR = RUN_BUDGETS.pullRequest.pricedAt;

const written = ({ targetMs, ceilingMs, maxCents }: Budget) => ({
  targetMs,
  ceilingMs,
  maxCents,
});

let root: string;
let taskDirectory: string;
let repository: string;

const options = (overrides: Partial<GateOptions> = {}): GateOptions => ({
  taskDirectory,
  questionFile: path.join(root, "question.json"),
  outputs: [],
  shapes: {},
  ledger: false,
  checks: false,
  maxRefusals: 2,
  memoryCgroup: path.join(root, "cgroup"),
  targetMs: 60_000,
  ceilingMs: 120_000,
  maxCents: 100,
  ...overrides,
});

const writeCgroup = (memoryKills: number, memoryLimit = "6442450944") => {
  const cgroup = path.join(root, "cgroup");

  mkdirSync(cgroup, { recursive: true });
  writeFileSync(path.join(cgroup, "memory.max"), `${memoryLimit}\n`);

  writeFileSync(
    path.join(cgroup, "memory.events"),
    `low 0\nhigh 0\nmax 3\noom ${memoryKills}\noom_kill ${memoryKills}\n`,
  );
};

const writeLedger = (rows: object[], file = "ledger.json") => {
  mkdirSync(path.dirname(path.join(taskDirectory, file)), { recursive: true });
  writeFileSync(path.join(taskDirectory, file), JSON.stringify({ rows }));
};

/**
 * Loads the gate extension into a stand-in for pi, and exposes each event as a function to call.
 *
 * @param flag The gate's options, or undefined for a pi started without the flag.
 * @param exec What `dev` answers, by its arguments.
 * @return The events' handlers, and the `dev` commands the gate ran.
 */
const load = (
  flag: GateOptions | undefined,
  exec: (args: string[]) => CommandResult = () => PASSED,
) => {
  const handlers = new Map<
    string,
    (event: unknown, context: PiContext) => Promise<unknown>
  >();

  const ran: string[][] = [];
  const context = { cwd: repository };

  const pi = {
    registerFlag: vi.fn(),
    getFlag: (name: string) =>
      name === GATE_FLAG && flag ? JSON.stringify(flag) : undefined,
    exec: async (_command: string, args: string[]) => {
      ran.push(args);

      return exec(args);
    },
    on: (
      event: string,
      handler: (event: unknown, context: PiContext) => Promise<unknown>,
    ) => {
      handlers.set(event, handler);
    },
  };

  gate(pi as unknown as PiApi);

  const emit = <Result>(event: string, payload: unknown) =>
    handlers.get(event)!(payload, context) as Promise<Result>;

  return {
    ran,
    registerFlag: pi.registerFlag,
    settle: (event: Partial<BeforeSettleEvent> = {}) =>
      emit<SettleProposal | undefined>("agent_before_settle", {
        outcome: "completed",
        entries: [],
        ...event,
      }),
    turnEnd: (event: Partial<TurnEndEvent> = {}) =>
      emit<SettleProposal | undefined>("turn_end", {
        outcome: "completed",
        entries: [],
        ...event,
      }),
    toolCall: (toolName: string, input: Record<string, unknown>) =>
      emit<ToolCallBlock | undefined>("tool_call", { toolName, input }),
    toolResult: () =>
      emit<ToolResultPatch | undefined>("tool_result", {
        toolName: "bash",
        content: [],
      }),
    spend: (dollars: number) =>
      emit<void>("message_end", {
        message: { role: "assistant", usage: { cost: { total: dollars } } },
      }),
    outcome: () =>
      gateFileSchema.parse(
        JSON.parse(readFileSync(path.join(taskDirectory, GATE_FILE), "utf8")),
      ),
  };
};

const refusal = (proposal: SettleProposal | undefined) =>
  (proposal?.entries.at(-1) as { content: string } | undefined)?.content;

const verdict = (id: string) => ({
  id,
  met: true,
  reason: "tests/codes.test.ts shows it",
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "coder-gate-"));
  taskDirectory = path.join(root, "task");
  repository = path.join(root, "repo");

  mkdirSync(taskDirectory);
  mkdirSync(repository);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("the gate's options", () => {
  it("are read from the JSON the host puts in the flag", () => {
    const host: HostGateOptions = PiServices.gate("pullRequest", true, ANCHOR);
    const read: GateOptions | undefined = parseOptions(JSON.stringify(host));

    expect(read).toEqual(host);

    expect(read).toMatchObject({
      taskDirectory: TASK_DIRECTORY,
      ledger: true,
      checks: true,
      maxRefusals: MAX_FINISH_REFUSALS,
      ...written(RUN_BUDGETS.pullRequest),
    });
  });

  it.each([
    undefined,
    "",
    true,
    "not json",
    "[]",
    '{"taskDirectory": "/task"}',
    JSON.stringify({
      ...PiServices.gate("review", false, ANCHOR),
      maxRefusals: "2",
    }),
    JSON.stringify({
      ...PiServices.gate("plan", false, ANCHOR),
      shapes: { [PLAN_FILE_PATH]: "essay" },
    }),
    JSON.stringify({
      ...PiServices.gate("plan", false, ANCHOR),
      shapes: undefined,
    }),
  ])("are none for %j, so a pi started without them runs ungated", (flag) => {
    expect(parseOptions(flag)).toBeUndefined();
  });

  it("ask each job for its own output file, and only a pull request for checks", () => {
    expect(PiServices.gate("investigation", true, ANCHOR)).toMatchObject({
      outputs: [expect.stringContaining("investigation.json")],
      ledger: false,
      checks: false,
      ...written(RUN_BUDGETS.investigation),
    });

    expect(PiServices.gate("review", false, ANCHOR)).toMatchObject({
      outputs: [expect.stringContaining("review.json")],
      shapes: {},
    });

    expect(PiServices.gate("pullRequest", false, ANCHOR)).toMatchObject({
      outputs: [],
      shapes: {},
      ledger: false,
      checks: true,
    });

    expect(PiServices.gate("plan", true, ANCHOR)).toMatchObject({
      outputs: [PLAN_FILE_PATH],
      shapes: { [PLAN_FILE_PATH]: "plan" },
      ledger: false,
      checks: false,
      ...written(RUN_BUDGETS.plan),
    });

    expect(PiServices.gate("exploration", false, ANCHOR)).toMatchObject({
      outputs: [ANSWER_FILE_PATH],
      shapes: { [ANSWER_FILE_PATH]: "text" },
      ledger: false,
      checks: false,
      ...written(RUN_BUDGETS.exploration),
    });

    expect(PiServices.gate("review", true, ANCHOR)).toMatchObject({
      outputs: [ACCEPTANCE_FILE_PATH, expect.stringContaining("review.json")],
      shapes: { [ACCEPTANCE_FILE_PATH]: "acceptance" },
      ledger: false,
      checks: false,
      ...written(RUN_BUDGETS.review),
    });

    expect(PiServices.reviewerGate(REVIEWER_BUDGET.pricedAt)).toMatchObject({
      outputs: [ACCEPTANCE_FILE_PATH, expect.stringContaining("review.json")],
      shapes: { [ACCEPTANCE_FILE_PATH]: "acceptance" },
      ledger: false,
      checks: false,
      changesDirectory: undefined,
      ...written(REVIEWER_BUDGET),
    });
  });

  it("point every run but a blind review at the changes the requester steers the task with", () => {
    expect(PiServices.gate("pullRequest", true, ANCHOR).changesDirectory).toBe(
      CHANGES_DIRECTORY,
    );

    expect(PiServices.gate("review", false, ANCHOR).changesDirectory).toBe(
      CHANGES_DIRECTORY,
    );

    expect(
      PiServices.reviewerGate(REVIEWER_BUDGET.pricedAt),
    ).not.toHaveProperty("changesDirectory", CHANGES_DIRECTORY);
  });
});

describe("the gate's budget", () => {
  it("is each job's as written on the model its costs were written for", () => {
    for (const job of [
      "pullRequest",
      "investigation",
      "review",
      "plan",
      "exploration",
    ] as const) {
      expect(
        PiServices.gate(job, false, RUN_BUDGETS[job].pricedAt),
      ).toMatchObject(written(RUN_BUDGETS[job]));
    }

    expect(PiServices.reviewerGate(REVIEWER_BUDGET.pricedAt)).toMatchObject(
      written(REVIEWER_BUDGET),
    );
  });

  it("scales the cost ceiling to the prices of the model pi runs on, but not the times", () => {
    const { targetMs, ceilingMs } = RUN_BUDGETS.pullRequest;

    expect(
      PiServices.gate("pullRequest", true, "claude-fable-5-2"),
    ).toMatchObject({ targetMs, ceilingMs, maxCents: 3000 });

    expect(PiServices.gate("pullRequest", true, "gpt-6.1-sol")).toMatchObject({
      targetMs,
      ceilingMs,
      maxCents: 750,
    });

    expect(
      PiServices.gate("exploration", false, "gpt-6-luna").maxCents,
    ).toBeCloseTo(7.5, 10);

    expect(PiServices.reviewerGate("claude-opus-5-5")).toMatchObject({
      ...written(REVIEWER_BUDGET),
      maxCents: 400,
    });

    expect(PiServices.reviewerGate("claude-haiku-5-5").maxCents).toBe(10);
  });

  it("is as written for a Gemini model, whose prices pi reads from its own catalog", () => {
    expect(
      PiServices.gate("pullRequest", true, "gemini-pro-latest"),
    ).toMatchObject(written(RUN_BUDGETS.pullRequest));

    expect(PiServices.reviewerGate("gemini-flash-latest")).toMatchObject(
      written(REVIEWER_BUDGET),
    );
  });
});

describe("the gate's notes", () => {
  it.each([
    { elapsedMs: 65_000, spentCents: 12 },
    { elapsedMs: 31 * 60_000, spentCents: 12 },
    { elapsedMs: 50 * 60_000, spentCents: 12 },
    { elapsedMs: 65_000, spentCents: 1500 },
  ])(
    "word the clock as the harness does at $elapsedMs ms and $spentCents cents",
    ({ elapsedMs, spentCents }) => {
      const now = 1_800_000_000_000;

      const clock = {
        startedAt: now - elapsedMs,
        ...written(RUN_BUDGETS.pullRequest),
        spentCents,
      };

      vi.useFakeTimers();
      vi.setSystemTime(now);

      const [timing, money] = clockNote(clock, now).split("; ");

      expect(timing).toBe(
        harnessClockNote(
          { ...clock, pausedMs: 0, graceCents: 0 },
          { used: 1, max: 2 },
        ).split("; ")[0],
      );

      expect(money).toBe(`$${(spentCents / 100).toFixed(2)} of $15.00 spent]`);
    },
  );

  it("word the refusals left as the harness does", () => {
    for (const refusals of [0, 1, 2]) {
      const state = {
        refusals,
        reminders: 0,
        spentCents: 0,
        callsPastCeiling: 0,
        memoryKills: undefined,
      };

      expect(refusalsNote(state, options())).toBe(
        harnessRefusalsNote({ refusals, maxRefusals: 2 }),
      );
    }
  });
});

describe("the gate's ledger check", () => {
  it("wants rows, each with its own id and a text", () => {
    expect(ledgerProblem(taskDirectory)).toContain(
      'dev ledger add "<what must be true>"',
    );

    writeLedger([]);

    expect(ledgerProblem(taskDirectory)).toContain("holds no acceptance rows");

    writeLedger([
      { id: "r1", text: "Codes are trimmed" },
      { id: "r1", text: " " },
    ]);

    expect(ledgerProblem(taskDirectory)).toMatch(
      /these ids repeat: r1; these rows lack an id or a text: r1/,
    );

    writeLedger([
      { id: "r1", text: "Codes are trimmed", verdict: "open", note: null },
    ]);

    expect(ledgerProblem(taskDirectory)).toBeUndefined();
  });

  it("wants every row the requester handed over kept as it was", () => {
    writeLedger(
      [
        { id: "r1", text: "Codes are trimmed" },
        { id: "r2", text: "Empty codes are refused" },
      ],
      "attachments/ledger.json",
    );

    writeLedger([
      { id: "r1", text: "Codes are trimmed, mostly" },
      { id: "r3", text: "Docs are updated" },
    ]);

    expect(ledgerProblem(taskDirectory)).toMatch(
      /missing or reworded, so restore them from .*attachments\/ledger\.json: r1, r2\./,
    );

    writeLedger([
      { id: "r2", text: "Empty codes are refused" },
      { id: "r1", text: "Codes are trimmed" },
      { id: "r3", text: "Docs are updated" },
    ]);

    expect(ledgerProblem(taskDirectory)).toBeUndefined();
  });
});

describe("the gate's output check", () => {
  it("wants every file written, and JSON files to parse", () => {
    const missing = path.join(root, "investigation.json");
    const notes = path.join(root, "notes.md");

    expect(outputsProblem([missing])).toContain(
      "investigation.json is missing",
    );

    writeFileSync(missing, "{ not json");
    writeFileSync(notes, "anything");

    expect(outputsProblem([notes, missing])).toContain(
      "investigation.json isn't valid JSON",
    );

    writeFileSync(missing, "{}");

    expect(outputsProblem([notes, missing])).toBeUndefined();
  });

  it("wants a text file to say something", () => {
    const answer = path.join(root, "answer.md");
    const shapes = { [answer]: "text" } as const;

    expect(outputsProblem([answer], shapes, taskDirectory)).toContain(
      "answer.md is missing",
    );

    writeFileSync(answer, " \n\n");

    expect(outputsProblem([answer], shapes, taskDirectory)).toContain(
      "answer.md is empty",
    );

    writeFileSync(answer, "Sessions are stored in Redis.\n");

    expect(outputsProblem([answer], shapes, taskDirectory)).toBeUndefined();
  });

  it("wants a plan with a summary, steps that each say how they're shown done, and its open questions", () => {
    const plan = path.join(root, "plan.json");
    const shapes = { [plan]: "plan" } as const;

    const step = {
      title: "Trim codes",
      description: "Trim in src/codes.ts",
      acceptance: ["A padded code is accepted"],
    };

    writeFileSync(plan, JSON.stringify({ summary: "Trim codes", steps: [] }));

    const problem = outputsProblem([plan], shapes, taskDirectory);

    expect(problem).toContain(
      "plan.json isn't a plan yet: steps must list at least one step; openQuestions must be a list",
    );

    expect(problem).toContain(
      '{"summary": "...", "steps": [{"title": "...", "description": "...", "acceptance": ["..."]}], "openQuestions": ["..."]}',
    );

    expect(planFlaws([])).toEqual(["it must be a JSON object"]);

    expect(
      planFlaws({
        summary: " ",
        steps: [step, "second", { ...step, title: 4, acceptance: [] }],
        openQuestions: [],
      }),
    ).toEqual([
      "summary must be text",
      "steps[1] must be an object",
      "steps[2].title must be text",
      "steps[2].acceptance must list at least one result a test or a command can show",
    ]);

    expect(
      planFlaws({ summary: "Trim codes", steps: [step], openQuestions: [""] }),
    ).toEqual([
      "openQuestions must be a list of questions, empty when there are none",
    ]);

    writeFileSync(
      plan,
      JSON.stringify({
        summary: "Trim codes",
        steps: [step],
        openQuestions: [],
      }),
    );

    expect(outputsProblem([plan], shapes, taskDirectory)).toBeUndefined();
  });

  it("wants a verdict on every row of the task's ledger, and on nothing else", () => {
    const acceptance = path.join(taskDirectory, "acceptance.json");
    const shapes = { [acceptance]: "acceptance" } as const;

    writeLedger([
      { id: "r1", text: "Codes are trimmed" },
      { id: "r2", text: "Empty codes are refused" },
    ]);

    writeFileSync(acceptance, JSON.stringify({ rows: [verdict("r1")] }));

    const problem = outputsProblem([acceptance], shapes, taskDirectory);

    expect(problem).toContain("acceptance.json doesn't judge the rows of");
    expect(problem).toContain("these rows have no verdict: r2");

    const rows = [{ id: "r1", text: "Codes are trimmed" }];

    expect(acceptanceFlaws({ verdicts: [] }, rows)).toEqual([
      "it must be a JSON object with a rows list",
    ]);

    expect(
      acceptanceFlaws(
        { rows: [{ id: "r1", met: "yes", reason: "Seen" }] },
        rows,
      ),
    ).toEqual(["every entry needs an id, met as true or false, and a reason"]);

    expect(
      acceptanceFlaws(
        { rows: [verdict("r1"), verdict("r1"), verdict("r9")] },
        rows,
      ),
    ).toEqual([
      "these ids aren't rows of the ledger: r9",
      "these rows are judged twice: r1",
    ]);

    expect(acceptanceFlaws({ rows: [] }, undefined)).toEqual([]);

    writeFileSync(
      acceptance,
      JSON.stringify({
        rows: [verdict("r2"), { ...verdict("r1"), met: false }],
      }),
    );

    expect(outputsProblem([acceptance], shapes, taskDirectory)).toBeUndefined();
  });
});

describe("the finish gate", () => {
  it("registers its flag, and does nothing for a pi started without it", async () => {
    const pi = load(undefined, () => FAILED);

    expect(pi.registerFlag).toHaveBeenCalledWith(
      GATE_FLAG,
      expect.objectContaining({ type: "string" }),
    );

    expect(await pi.settle()).toBeUndefined();
    expect(await pi.toolCall("write", { path: "total.mjs" })).toBeUndefined();
    expect(await pi.toolResult()).toBeUndefined();
    expect(pi.ran).toEqual([]);
  });

  it("refuses a finish for the first thing wrong, cheapest check first, and says how often it still may", async () => {
    const output = path.join(root, "pull_request.json");

    const pi = load(
      options({ outputs: [output], ledger: true, checks: true }),
      () => FAILED,
    );

    const first = await pi.settle({ entries: ["earlier"] });

    expect(first).toMatchObject({
      continue: true,
      entries: ["earlier", { type: "custom_message", display: false }],
    });

    expect(refusal(first)).toMatch(
      /^You aren't finished: .*pull_request\.json is missing/,
    );

    expect(refusal(first)).toContain(
      "finish can be refused 1 more time before the work is delivered as it stands.",
    );

    expect(pi.ran).toEqual([]);

    expect(pi.outcome()).toEqual({
      finished: false,
      forced: false,
      refusals: 1,
      overridden: [expect.stringContaining("is missing")],
    });

    writeFileSync(output, "{}");

    const second = await pi.settle();

    expect(refusal(second)).toContain("holds no acceptance rows");

    expect(refusal(second)).toContain(
      "The next finish delivers the work as it stands.",
    );

    expect(pi.ran).toEqual([]);
  });

  it("refuses to finish a plan that isn't one yet, without running the repository's checks", async () => {
    const plan = path.join(root, "plan.json");

    const pi = load(
      options({ outputs: [plan], shapes: { [plan]: "plan" } }),
      () => FAILED,
    );

    writeFileSync(
      plan,
      JSON.stringify({ summary: "Trim codes", steps: [{ title: "Trim" }] }),
    );

    expect(refusal(await pi.settle())).toMatch(
      /^You aren't finished: .*plan\.json isn't a plan yet: steps\[0\]\.description must be text/,
    );

    writeFileSync(
      plan,
      JSON.stringify({
        summary: "Trim codes",
        steps: [
          {
            title: "Trim",
            description: "In src/codes.ts",
            acceptance: ["A padded code is accepted"],
          },
        ],
        openQuestions: [],
      }),
    );

    expect(await pi.settle()).toBeUndefined();
    expect(pi.ran).toEqual([]);

    expect(pi.outcome()).toMatchObject({
      finished: true,
      forced: false,
      refusals: 1,
    });
  });

  it("refuses a change that fails the repository's checks or holds a secret, with what dev printed", async () => {
    writeLedger([{ id: "r1", text: "Codes are trimmed" }]);

    const failing = load(options({ ledger: true, checks: true }), () => FAILED);

    const leaking = load(options({ checks: true }), (args) =>
      args[0] === "scan"
        ? { ...FAILED, stdout: "gitleaks: github-pat in config.js:3" }
        : PASSED,
    );

    expect(refusal(await failing.settle())).toMatch(
      /`dev check` failed:\ntest in \.: failed\ndev check: FAILED\nFix what your change broke/,
    );

    expect(failing.ran).toEqual([["check"]]);

    expect(refusal(await leaking.settle())).toMatch(
      /`dev scan --secrets` failed:\ngitleaks: github-pat in config\.js:3\nTake the secret out/,
    );

    expect(leaking.ran).toEqual([["check"], ["scan", "--secrets"]]);
  });

  it("lets work that passes every check finish, and records it for the host", async () => {
    writeLedger([{ id: "r1", text: "Codes are trimmed" }]);

    const pi = load(options({ ledger: true, checks: true }));

    expect(await pi.settle()).toBeUndefined();
    expect(pi.ran).toEqual([["check"], ["scan", "--secrets"]]);

    expect(pi.outcome()).toEqual({
      finished: true,
      forced: false,
      refusals: 0,
      overridden: [],
    });
  });

  it("doesn't refuse work for a check that couldn't run, and records that it checked nothing", async () => {
    const broken = load(options({ checks: true }), () => ({
      code: 2,
      stdout: "",
      stderr: "dev: no base commit",
      killed: false,
    }));

    const slow = load(options({ checks: true }), () => ({
      code: 143,
      stdout: "",
      stderr: "",
      killed: true,
    }));

    const missing = load(options({ checks: true }), () => {
      throw new Error("spawn dev ENOENT");
    });

    expect(await broken.settle()).toBeUndefined();

    expect(broken.outcome()).toEqual({
      finished: true,
      forced: false,
      refusals: 0,
      overridden: [
        "`dev check` couldn't run, so it checked nothing: dev: no base commit",
        "`dev scan --secrets` couldn't run, so it checked nothing: dev: no base commit",
      ],
    });

    expect(await slow.settle()).toBeUndefined();

    expect(slow.outcome().overridden[0]).toBe(
      "`dev check` didn't finish within 15 minutes, so it checked nothing.",
    );

    expect(await missing.settle()).toBeUndefined();

    expect(missing.outcome().overridden[0]).toBe(
      "`dev check` couldn't run, so it checked nothing: spawn dev ENOENT",
    );
  });

  it("counts a check pi killed at its timeout as unchecked, whatever exit code pi reports for it", async () => {
    for (const code of [0, 1, 137, 143]) {
      const pi = load(options({ checks: true }), () => ({
        code,
        stdout: "test in .: failed",
        stderr: "",
        killed: true,
      }));

      expect(await pi.settle(), `exit code ${code}`).toBeUndefined();

      expect(pi.outcome(), `exit code ${code}`).toEqual({
        finished: true,
        forced: false,
        refusals: 0,
        overridden: [
          "`dev check` didn't finish within 15 minutes, so it checked nothing.",
          "`dev scan --secrets` didn't finish within 3 minutes, so it checked nothing.",
        ],
      });
    }
  });

  it("delivers the work as it stands after its last refusal, recording everything still wrong", async () => {
    const pi = load(
      options({ ledger: true, checks: true, maxRefusals: 2 }),
      () => FAILED,
    );

    expect(await pi.settle()).toMatchObject({ continue: true });
    expect(await pi.settle()).toMatchObject({ continue: true });
    expect(await pi.settle()).toBeUndefined();

    expect(pi.outcome()).toEqual({
      finished: true,
      forced: true,
      refusals: 2,
      overridden: [
        expect.stringContaining("holds no acceptance rows"),
        expect.stringContaining("`dev check` failed"),
        expect.stringContaining("`dev scan --secrets` failed"),
      ],
    });
  });

  it("delivers the work as it stands once the run's money is spent, with what its checks found", async () => {
    const spent = load(options({ checks: true, maxCents: 50 }), () => FAILED);

    await spent.spend(0.3);
    await spent.spend(0.25);

    expect(await spent.settle()).toBeUndefined();
    expect(spent.ran).toEqual([["check"], ["scan", "--secrets"]]);

    expect(spent.outcome()).toMatchObject({
      finished: true,
      forced: true,
      refusals: 0,
      overridden: [
        expect.stringContaining("`dev check` failed"),
        expect.stringContaining("`dev scan --secrets` failed"),
      ],
    });
  });

  it("delivers a run past its time ceiling without the checks that could outlast it, and says so", async () => {
    const late = load(
      options({
        outputs: [path.join(root, "missing.json")],
        checks: true,
        ceilingMs: 0,
      }),
      () => FAILED,
    );

    expect(await late.settle()).toBeUndefined();
    expect(late.ran).toEqual([]);

    expect(late.outcome()).toEqual({
      finished: true,
      forced: true,
      refusals: 0,
      overridden: [
        expect.stringContaining("missing.json is missing"),
        "The run was past its time ceiling, so `dev check` and the secret scan didn't run on the final change.",
      ],
    });
  });

  it("checks nothing of a run that stopped to ask a question, or that didn't complete", async () => {
    const pi = load(options({ ledger: true, checks: true }), () => FAILED);

    expect(await pi.settle({ outcome: "error" })).toBeUndefined();

    writeFileSync(path.join(root, "question.json"), "{}");

    expect(await pi.settle()).toBeUndefined();
    expect(pi.ran).toEqual([]);
  });

  it("ends every tool result with the time and money used", async () => {
    const pi = load(options());

    await pi.spend(0.42);

    expect(await pi.toolResult()).toEqual({
      content: [
        {
          type: "text",
          text: "\n[0:00 used, target 1:00, ceiling 2:00; $0.42 of $1.00 spent]",
        },
      ],
    });
  });

  it("warns once when something pi ran was killed for running out of the memory it shares", async () => {
    const pi = load(options());

    writeCgroup(2);
    await pi.toolCall("bash", { command: "pnpm test" });
    writeCgroup(3);

    const [warning, clock] = (await pi.toolResult())!.content as TextContent[];
    const next = await pi.toolResult();

    expect(warning?.text).toBe(
      "\n[Something you ran was killed for using up the 6.0 GiB of memory everything you run shares. " +
        "Run one command at a time in the foreground, and keep test runs to the files or test names " +
        "that bear on the work.]",
    );

    expect(clock?.text).toContain("used, target 1:00");
    expect(next?.content).toHaveLength(1);
  });

  it("warns of no kill from before pi's first tool, and of one without its limit when there is none", async () => {
    const pi = load(options());

    writeCgroup(5, "max");
    await pi.toolCall("bash", { command: "ls" });

    const quiet = await pi.toolResult();

    writeCgroup(6, "max");

    const [warning] = (await pi.toolResult())!.content as TextContent[];

    expect(quiet?.content).toHaveLength(1);
    expect(warning?.text).toContain("using up the memory everything");
  });

  it("holds a run that keeps a ledger to writing its rows before it edits the repository", async () => {
    const pi = load(options({ ledger: true }));

    expect(await pi.toolCall("bash", { command: "ls" })).toBeUndefined();

    expect(
      await pi.toolCall("write", {
        path: path.join(taskDirectory, "notes.md"),
      }),
    ).toBeUndefined();

    expect(await pi.toolCall("edit", { path: "src/total.mjs" })).toEqual({
      block: true,
      reason: expect.stringContaining("dev ledger add"),
    });

    writeLedger([{ id: "r1", text: "Codes are trimmed" }]);

    expect(
      await pi.toolCall("edit", { path: "src/total.mjs" }),
    ).toBeUndefined();
  });

  it("stops reminding about the ledger once it has as often as a finish may be refused", async () => {
    const pi = load(options({ ledger: true, maxRefusals: 2 }));
    const unheld = load(options({ ledger: false }));

    expect(await pi.toolCall("write", { path: "a.mjs" })).toMatchObject({
      block: true,
    });

    expect(await pi.toolCall("write", { path: "a.mjs" })).toMatchObject({
      block: true,
    });

    expect(await pi.toolCall("write", { path: "a.mjs" })).toBeUndefined();
    expect(await unheld.toolCall("write", { path: "a.mjs" })).toBeUndefined();
  });

  it("lets a run that is out of time wrap up, then stops its tools", async () => {
    const pi = load(options({ ceilingMs: 0 }));

    for (let call = 0; call < CALLS_ALLOWED_PAST_CEILING; call++) {
      expect(
        await pi.toolCall("bash", { command: "git commit" }),
      ).toBeUndefined();
    }

    expect(await pi.toolCall("bash", { command: "ls" })).toEqual({
      block: true,
      reason: expect.stringContaining("Time is up"),
      terminate: true,
    });

    expect((await pi.toolResult())?.content.at(-1)).toMatchObject({
      text: expect.stringContaining("time is up"),
    });
  });
});

const changesDirectory = () => path.join(root, "changes");

const queueChange = (name: string, text: string) => {
  mkdirSync(path.join(changesDirectory(), "pending"), { recursive: true });

  writeFileSync(
    path.join(changesDirectory(), "pending", name),
    JSON.stringify({ text }),
  );
};

const listChanges = (state: string) =>
  existsSync(path.join(changesDirectory(), state))
    ? readdirSync(path.join(changesDirectory(), state)).toSorted()
    : [];

describe("the gate's steering", () => {
  it("hands pi each pending change at the end of a turn, oldest first, and moves it to delivered", async () => {
    const pi = load(options({ changesDirectory: changesDirectory() }));
    const earlier = { type: "custom", customType: "other" };

    queueChange("0001.json", "Use cents, not dollars");
    queueChange("0000.json", "Rename total to sum");

    const proposal = await pi.turnEnd({ entries: [earlier] });

    expect(proposal).toEqual({
      entries: [
        earlier,
        expect.objectContaining({
          type: "custom_message",
          customType: CHANGE_MESSAGE_TYPE,
          content: expect.stringContaining("Rename total to sum"),
          display: true,
        }),
        expect.objectContaining({
          content: expect.stringContaining("Use cents, not dollars"),
        }),
      ],
      continue: true,
    });

    expect(listChanges("pending")).toEqual([]);
    expect(listChanges("delivered")).toEqual(["0000.json", "0001.json"]);
    expect(await pi.turnEnd()).toBeUndefined();
  });

  it("asks a run that keeps a ledger to add each new requirement as a row", async () => {
    const pi = load(
      options({ changesDirectory: changesDirectory(), ledger: true }),
    );

    const unheld = load(options({ changesDirectory: changesDirectory() }));

    queueChange("0000.json", "Also trim tabs");
    const held = refusal(await pi.turnEnd());

    queueChange("0001.json", "Also trim tabs");
    const free = refusal(await unheld.turnEnd());

    expect(held).toContain("dev ledger add");
    expect(held).toContain("newest instruction wins");
    expect(free).not.toContain("dev ledger add");
  });

  it("hands pi a change before a finish, ahead of the checks and without counting a refusal", async () => {
    const pi = load(
      options({
        changesDirectory: changesDirectory(),
        checks: true,
        maxRefusals: 1,
      }),
      () => FAILED,
    );

    queueChange("0000.json", "Trim tabs too");

    const steered = await pi.settle();
    const refused = await pi.settle();

    expect(refusal(steered)).toContain("Trim tabs too");
    expect(steered?.continue).toBe(true);
    expect(pi.ran).toEqual([["check"]]);
    expect(refusal(refused)).toContain("You aren't finished");
  });

  it("leaves a change pending for the host while pi waits on its question, or when a turn didn't complete", async () => {
    const pi = load(options({ changesDirectory: changesDirectory() }));

    queueChange("0000.json", "Trim tabs too");

    expect(await pi.turnEnd({ outcome: "aborted" })).toBeUndefined();

    writeFileSync(path.join(root, "question.json"), "{}");

    expect(await pi.turnEnd()).toBeUndefined();
    expect(await pi.settle()).toBeUndefined();
    expect(listChanges("pending")).toEqual(["0000.json"]);
  });

  it("hands nothing to a run the host doesn't steer, such as a blind review", async () => {
    const pi = load(options());

    queueChange("0000.json", "Trim tabs too");

    expect(await pi.turnEnd()).toBeUndefined();
    expect(listChanges("pending")).toEqual(["0000.json"]);
  });
});

const PREFIX = "agentjam/12345678-";

const manifestRules = (): ManifestRules => ({
  file: path.join(root, "pull_requests.json"),
  branchPrefix: PREFIX,
  descriptionsDirectory: path.join(root, "pull_requests"),
  maxPullRequests: 3,
});

const describedEntry = (id: string, base: string, rows: string[]) => {
  const descriptionPath = path.join(root, "pull_requests", `${id}.md`);

  mkdirSync(path.dirname(descriptionPath), { recursive: true });
  writeFileSync(descriptionPath, `What ${id} adds.`);

  return {
    id,
    branch: `${PREFIX}${id}`,
    base,
    title: `Add ${id}`,
    descriptionPath,
    rows,
  };
};

const ROWS = [
  { id: "r1", text: "The API takes coupons" },
  { id: "r2", text: "Checkout shows coupons" },
];

const BRANCHES = [`${PREFIX}api`, `${PREFIX}ui`];

describe("the gate's manifest check", () => {
  it("passes a manifest whose entries are the agent's branches, each based on the base or an earlier entry, covering every row once", () => {
    const manifest = {
      pullRequests: [
        describedEntry("api", "base", ["r1"]),
        describedEntry("ui", "api", ["r2"]),
      ],
    };

    expect(manifestFlaws(manifest, manifestRules(), ROWS, BRANCHES)).toEqual(
      [],
    );
  });

  it("finds every way a manifest can't be opened from", () => {
    const manifest = {
      pullRequests: [
        { ...describedEntry("api", "ui", ["r1", "r1", "r9"]), branch: "main" },
        describedEntry("ui", "base", []),
        describedEntry("docs", "base", []),
        {
          ...describedEntry("Bad_Id", "base", []),
          descriptionPath: "/etc/passwd",
        },
      ],
    };

    expect(manifestFlaws(manifest, manifestRules(), ROWS, BRANCHES)).toEqual([
      "it lists 4 pull requests, and this task may open at most 3",
      "these ids aren't lowercase letters, digits and dashes of at most 30 characters: Bad_Id",
      `these entries' branches aren't ${PREFIX}<id>: api`,
      "these entries' branches don't exist: docs, Bad_Id",
      'these entries\' base is neither "base" nor the id of an entry listed before them: api',
      `these entries' descriptionPath isn't a file written in ${path.join(root, "pull_requests")}: Bad_Id`,
      "these acceptance rows belong to no entry: r2",
      "these rows aren't rows of the ledger: r9",
      "these rows belong to more than one entry: r1",
    ]);
  });

  it("wants an object listing at least one entry with every field", () => {
    expect(
      manifestFlaws({ pullRequests: [] }, manifestRules(), ROWS, BRANCHES),
    ).toEqual([
      "it must be a JSON object with a pullRequests list of at least one entry",
    ]);

    expect(
      manifestFlaws(
        { pullRequests: [{ id: "api" }] },
        manifestRules(),
        ROWS,
        BRANCHES,
      ),
    ).toEqual([
      "every entry needs an id, a branch, a base, a title, a descriptionPath and a rows list of row ids",
    ]);
  });

  it("refuses a finish with a manifest that isn't usable, listing the checkout's branches with git", async () => {
    writeLedger(ROWS);

    writeFileSync(
      manifestRules().file,
      JSON.stringify({ pullRequests: [describedEntry("api", "base", ["r1"])] }),
    );

    const pi = load(options({ manifest: manifestRules() }), (args) =>
      args[0] === "for-each-ref"
        ? { ...PASSED, stdout: `${BRANCHES.join("\n")}\n` }
        : PASSED,
    );

    const refused = refusal(await pi.settle());

    expect(refused).toContain(
      `${manifestRules().file} isn't a usable manifest yet`,
    );

    expect(refused).toContain("these acceptance rows belong to no entry: r2");
    expect(refused).toContain(`"branch": "${PREFIX}api"`);

    expect(pi.ran).toEqual([
      ["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
    ]);
  });

  it("lets a run that wrote no manifest finish, since it opens one pull request", async () => {
    const pi = load(options({ manifest: manifestRules() }));

    expect(await pi.settle()).toBeUndefined();
    expect(pi.ran).toEqual([]);
  });

  it("is only asked of a task that may open more than one pull request", () => {
    expect(constructManifestRules("agentjam/12345678", 1)).toBeUndefined();

    const rules = constructManifestRules("agentjam/12345678", 3)!;

    expect(rules).toEqual({
      file: PULL_REQUESTS_FILE_PATH,
      branchPrefix: PREFIX,
      descriptionsDirectory: PULL_REQUEST_DESCRIPTIONS_DIRECTORY,
      maxPullRequests: 3,
    });

    expect(PiServices.gate("pullRequest", true, ANCHOR, rules).manifest).toBe(
      rules,
    );

    expect(parseOptions(JSON.stringify(options({ manifest: rules })))).toEqual(
      options({ manifest: rules }),
    );

    expect(
      parseOptions(JSON.stringify({ ...options(), manifest: { file: 1 } })),
    ).toBeUndefined();
  });
});

const LS_FILES = ["ls-files", "--stage", "--", "dev", "bin/dev"];

const LINT_RERUN = "cd services/api && pnpm run lint";

const TEST_RERUN =
  "cd services/api && pnpm exec vitest run tests/coupons.test.ts";

const descriptionFile = () => path.join(root, "pull_request.md");

const descriptionsDirectory = () => path.join(root, "pull_requests");

const describeChange = (testing: string, file = descriptionFile()) => {
  mkdirSync(path.dirname(file), { recursive: true });

  writeFileSync(
    file,
    `## Summary\n\nTrims coupon codes.\n\n## Testing\n\n${testing}\n`,
  );
};

const recordDevRuns = () => {
  writeFileSync(
    path.join(taskDirectory, "checks.json"),
    JSON.stringify({
      results: [
        {
          project: "services/api",
          command: "pnpm run lint",
          rerun: LINT_RERUN,
        },
        {
          project: ".",
          command: "git hook run pre-commit",
          rerun: "git hook run pre-commit",
        },
      ],
    }),
  );

  writeFileSync(
    path.join(taskDirectory, "prove.json"),
    JSON.stringify({ command: TEST_RERUN, rerun: TEST_RERUN }),
  );
};

const describing = (
  overrides: Partial<GateOptions> = {},
  exec: (args: string[]) => CommandResult = () => PASSED,
) =>
  load(
    options({
      descriptions: [descriptionFile(), descriptionsDirectory()],
      ...overrides,
    }),
    exec,
  );

describe("the gate's description check", () => {
  it.each([
    "I did a dev check regarding the coupon codes, and dev prove showed the test fails without the fix.",
    "- `pnpm dev`: the checkout page loads.",
    "- `npm run dev`: the checkout page loads.",
    "- Started the app with `dev`, the repository's script.",
    "```sh\npnpm dev\n```",
    "- `dev check: passed` was printed.",
  ])(
    "passes %j, which runs no command of the sandbox's dev",
    async (testing) => {
      describeChange(testing);

      const pi = describing();

      expect(await pi.settle()).toBeUndefined();
      expect(pi.ran).toEqual([]);
    },
  );

  it.each([
    "- `dev check`: passed.",
    "- `dev prove --test tests/codes.test.ts -- bash -lc 'pnpm test'`: the test fails without the fix.",
    "```console\n$ dev prove --test tests/codes.test.ts -- pnpm exec vitest run tests/codes.test.ts\n```",
    "~~~\ndev check --only test\n~~~",
  ])(
    "refuses %j once, listing the commands dev ran to cite instead",
    async (testing) => {
      describeChange(testing);
      recordDevRuns();

      const pi = describing({ maxRefusals: 1 });
      const refused = await pi.settle();

      expect(refused).toMatchObject({
        continue: true,
        entries: [{ type: "custom_message", display: false }],
      });

      expect(refusal(refused)).toMatch(
        /^You aren't finished: the pull request description cites `dev`/,
      );

      expect(refusal(refused)).toContain(`- ${descriptionFile()}: \`dev `);

      expect(refusal(refused)).toContain(
        `were:\n  ${LINT_RERUN}\n  git hook run pre-commit\n  ${TEST_RERUN}\n`,
      );

      expect(refusal(refused)).not.toContain("can be refused");
      expect(pi.ran).toEqual([LS_FILES]);
      expect(await pi.settle()).toBeUndefined();
    },
  );

  it("names each invocation it finds, and only those", () => {
    expect(
      devInvocations(
        [
          "Ran `dev check` and `dev scan --secrets`, then `pnpm dev`.",
          "```",
          "$ dev ledger",
          "npm run dev",
          "  dev detect --json",
          "```",
          "Then `dev` and dev prove in prose.",
        ].join("\n"),
      ),
    ).toEqual([
      "dev check",
      "dev scan --secrets",
      "dev ledger",
      "dev detect --json",
    ]);
  });

  it("checks every description of a change split into several pull requests", async () => {
    const split = path.join(descriptionsDirectory(), "ui.md");

    describeChange("- `pnpm exec vitest run`: passed.");
    describeChange("- `dev check`: passed.", split);

    const refused = refusal(await describing().settle());

    expect(refused).toContain(`- ${split}: \`dev check\``);
    expect(refused).not.toContain(`- ${descriptionFile()}:`);
    expect(refused).toContain("`dev` recorded no command it ran");
  });

  it("passes a repository that tracks a dev executable of its own", async () => {
    describeChange("- `dev check`: passed.");

    const pi = describing({}, (args) =>
      args[0] === "ls-files"
        ? {
            ...PASSED,
            stdout:
              "100755 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\tbin/dev\n",
          }
        : PASSED,
    );

    expect(await pi.settle()).toBeUndefined();
    expect(pi.ran).toEqual([LS_FILES]);

    expect(tracksOwnDev("120000 abc 0\tdev\n")).toBe(true);
    expect(tracksOwnDev("100644 abc 0\tdev\n")).toBe(false);
    expect(tracksOwnDev("100755 abc 0\tdev/setup.sh\n")).toBe(false);
    expect(tracksOwnDev("")).toBe(false);
  });

  it("never refuses twice in a task, nor counts its refusal against the finish's", async () => {
    describeChange("- `dev check`: passed.");

    const pi = describing({ checks: true, maxRefusals: 1 }, (args) =>
      args[0] === "check" ? FAILED : { ...PASSED, stdout: "" },
    );

    const described = await pi.settle();

    expect(refusal(described)).toContain("cites `dev`");

    expect(pi.outcome()).toEqual({
      finished: false,
      forced: false,
      refusals: 0,
      overridden: [],
    });

    expect(existsSync(path.join(taskDirectory, DESCRIPTION_REFUSAL_FILE))).toBe(
      true,
    );

    const checked = refusal(await pi.settle());

    expect(checked).toContain("`dev check` failed");

    expect(checked).toContain(
      "The next finish delivers the work as it stands.",
    );

    expect(await pi.settle()).toBeUndefined();

    expect(pi.outcome()).toMatchObject({
      finished: true,
      forced: true,
      refusals: 1,
      overridden: [expect.stringContaining("`dev check` failed")],
    });

    const restarted = describing();

    expect(await restarted.settle()).toBeUndefined();
    expect(restarted.ran).toEqual([]);
  });

  it("lets a run whose time is up deliver its description as it stands", async () => {
    describeChange("- `dev check`: passed.");

    const pi = describing({ ceilingMs: 0 });

    expect(await pi.settle()).toBeUndefined();
    expect(pi.ran).toEqual([]);
  });

  it("is only asked of a run that writes pull request descriptions", () => {
    expect(PiServices.gate("pullRequest", true, ANCHOR).descriptions).toEqual([
      PULL_REQUEST_BODY_FILE_PATH,
      PULL_REQUEST_DESCRIPTIONS_DIRECTORY,
    ]);

    expect(
      PiServices.gate("investigation", false, ANCHOR).descriptions,
    ).toEqual([]);

    expect(
      PiServices.reviewerGate(REVIEWER_BUDGET.pricedAt).descriptions,
    ).toEqual([]);

    expect(
      parseOptions(JSON.stringify({ ...options(), descriptions: [1] })),
    ).toBeUndefined();
  });

  it.skipIf(!HAS_PYTHON)("knows every subcommand the dev CLI has", () => {
    const { stdout } = spawnSync(
      "python3",
      [path.join(DEV_DIRECTORY, "dev.py"), "--help"],
      { encoding: "utf8", env: { ...process.env, COLUMNS: "200" } },
    );

    const subcommands = [...stdout.matchAll(/^ {4}([a-z]+)\s/gm)].map(
      ([, name]) => name,
    );

    expect(subcommands).toEqual(DEV_SUBCOMMANDS);
  });
});
