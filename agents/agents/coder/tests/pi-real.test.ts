import { SkillCommands } from "@agentjam/lib-harness";
import type { IncomingMessage, IncomingTask } from "@agentjam/sdk";
import type * as E2b from "e2b";
import { Sandbox } from "e2b";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANSWER_FILE_PATH,
  INVESTIGATION_FILE_PATH,
  PLAN_FILE_PATH,
  REVIEW_FILE_PATH,
  REVIEWER_SYSTEM_PROMPT_PATH,
  SESSIONS_DIRECTORY,
  SKILLS_DIRECTORY,
  SKILLS_SOURCE_DIRECTORY,
  SYSTEM_PROMPT_PATH,
} from "../src/pi/constants.js";
import { PiServices } from "../src/pi/services.js";
import { planFileSchema, type PiJob, type PiSession } from "../src/pi/types.js";
import { piSkills } from "../src/pi/utils.js";
import { GATE_EXTENSION_PATH, PI_CGROUP } from "../src/sandbox/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import type { BootOptions } from "../src/sandbox/types.js";
import { SteeringServices } from "../src/steering/services.js";
import {
  ACCEPTANCE_FILE_PATH,
  CHANGES_DIRECTORY,
  GATE_FILE_PATH,
  LEDGER_FILE_PATH,
} from "../src/task/constants.js";
import { BOOT_OPTIONS, isPiRun } from "./fakes.js";
import {
  fakeModel,
  HAS_PI,
  localRemote,
  localSandbox,
  requestText,
  type FakeModel,
  type LocalSandbox,
  type ModelStep,
} from "./local.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return { ...actual, Sandbox: { create: vi.fn() } };
});

vi.mock("../src/checkpoints/commands.js");

const CALLBACKS = {
  signal: new AbortController().signal,
  onUpdate: () => {},
  onCostCents: () => {},
  onEvent: () => {},
};

const SHOP = {
  "README.md": "# Shop\n",
  "package.json":
    '{"name": "shop", "type": "module", "scripts": {"test": "node --test"}}\n',
  "total.mjs":
    "export const total = (prices) => {\n  let sum = 0;\n\n  for (const price of prices) sum += price;\n\n  return sum;\n};\n",
  "total.test.mjs":
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { total } from "./total.mjs";\n\n' +
    'test("sums a cart", () => assert.equal(total([1, 2]), 3));\n',
};

const WRONG_TOTAL = "export const total = () => 0;\n";

const RIGHT_TOTAL =
  "export const total = (prices) => prices.reduce((sum, price) => sum + price, 0);\n";

const CLOCK_NOTE =
  /\[\d+:\d\d used, target 25:00, ceiling 40:00; \$\d+\.\d\d of \$15\.00 spent\]/;

let model: FakeModel;
let local: LocalSandbox;
let remote: ReturnType<typeof localRemote>;

const start = async (script: ModelStep[]) => {
  model = await fakeModel(script);
  local = localSandbox(model, SHOP);
};

const boot = async (
  job: PiJob,
  session: PiSession | undefined,
  options: Partial<BootOptions> = {},
) => {
  remote = localRemote(local);
  vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

  const sandbox = await CodingSandbox.boot({
    ...BOOT_OPTIONS,
    job,
    session,
    ...options,
  });

  await sandbox.writeFiles([
    { path: SYSTEM_PROMPT_PATH, data: "Answer briefly." },
    { path: INVESTIGATION_FILE_PATH, data: "{}" },
    { path: REVIEW_FILE_PATH, data: "{}" },
    ...(await PiServices.skillFiles(job)),
  ]);

  return sandbox;
};

const inSandbox = (file: string) => path.join(local.root, file);

const xmlEscaped = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const metVerdict = (id: string) => ({
  id,
  met: true,
  reason: "total.test.mjs shows it.",
});

const sessionFiles = () => {
  try {
    return readdirSync(path.join(local.root, SESSIONS_DIRECTORY)).toSorted();
  } catch {
    return [];
  }
};

describe.skipIf(!HAS_PI)(
  "the pinned pi, run by CodingSandbox on this machine",
  () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    afterEach(async () => {
      await model.close();
      rmSync(local.root, { recursive: true, force: true });
    });

    it("continues one conversation across the runs of a task", async () => {
      await start([
        { text: "It crashes on empty carts." },
        { text: "Yes, since March." },
      ]);

      const sandbox = await boot("investigation", {
        id: "task-1",
        forkFrom: undefined,
      });

      const first = await sandbox.code({
        prompt: "Why does checkout crash?",
        ...CALLBACKS,
      });

      const second = await sandbox.code({
        prompt: "Has it always?",
        ...CALLBACKS,
      });

      expect(first).toMatchObject({
        summary: "It crashes on empty carts.",
        failure: undefined,
      });

      expect(second).toMatchObject({
        summary: "Yes, since March.",
        failure: undefined,
      });

      expect(requestText(model.requests[0]!)).not.toContain("Has it always?");

      expect(requestText(model.requests[1]!)).toContain(
        "Why does checkout crash?",
      );

      expect(requestText(model.requests[1]!)).toContain(
        "It crashes on empty carts.",
      );

      expect(sessionFiles()).toEqual([
        expect.stringMatching(/_task-1\.jsonl$/),
      ]);

      expect(await sandbox.continuesEarlierSession()).toBe(false);
    }, 60_000);

    it.each([
      "pullRequest",
      "investigation",
      "review",
      "plan",
      "exploration",
    ] as const)(
      "offers the %s job's skills to the model by name and description",
      async (job) => {
        await start([{ text: "Nothing to do." }]);

        const sandbox = await boot(job, undefined);

        await sandbox.code({
          prompt: "Say there is nothing to do.",
          ...CALLBACKS,
        });

        const offered = requestText(model.requests[0]!);
        const skills = await SkillCommands.load(SKILLS_SOURCE_DIRECTORY);

        for (const name of piSkills(job)) {
          const { description } = skills.find((skill) => skill.name === name)!;

          expect(offered, name).toContain(
            `${SKILLS_DIRECTORY}/${name}/SKILL.md`,
          );

          expect(offered, name).toContain(
            `<description>${xmlEscaped(description)}</description>`,
          );
        }
      },
      60_000,
    );

    it("forks a finished task's session into a new task's, leaving the first as it was", async () => {
      await start([
        { text: "It crashes on empty carts." },
        { text: "Fixed the empty cart." },
        { text: "Added a test." },
      ]);

      const investigation = await boot("investigation", {
        id: "task-1",
        forkFrom: undefined,
      });

      await investigation.code({
        prompt: "Why does checkout crash?",
        ...CALLBACKS,
      });

      const pullRequest = await boot("pullRequest", {
        id: "task-2",
        forkFrom: "task-1",
      });

      expect(await pullRequest.continuesEarlierSession()).toBe(true);
      expect(await pullRequest.forksSession()).toBe(true);

      const fix = await pullRequest.code({
        prompt: "Fix what you found.",
        ...CALLBACKS,
      });

      expect(await pullRequest.forksSession()).toBe(false);

      expect(fix).toMatchObject({
        summary: "Fixed the empty cart.",
        failure: undefined,
      });

      expect(requestText(model.requests[1]!)).toContain(
        "It crashes on empty carts.",
      );

      expect(await pullRequest.continuesEarlierSession()).toBe(true);

      expect(sessionFiles()).toEqual([
        expect.stringMatching(/_task-1\.jsonl$/),
        expect.stringMatching(/_task-2\.jsonl$/),
      ]);

      const again = await pullRequest.code({
        prompt: "Add a test.",
        ...CALLBACKS,
      });

      expect(again).toMatchObject({
        summary: "Added a test.",
        failure: undefined,
      });

      expect(requestText(model.requests[2]!)).toContain(
        "Fixed the empty cart.",
      );

      expect(sessionFiles()).toHaveLength(2);
    }, 60_000);

    it("starts cold, and still runs, when the session to continue from is gone", async () => {
      await start([{ text: "Fixed the empty cart." }]);

      const sandbox = await boot("pullRequest", {
        id: "task-2",
        forkFrom: "task-1",
      });

      expect(await sandbox.continuesEarlierSession()).toBe(false);
      expect(await sandbox.forksSession()).toBe(false);

      const run = await sandbox.code({
        prompt: "Fix the empty cart crash.",
        ...CALLBACKS,
      });

      expect(run).toMatchObject({
        summary: "Fixed the empty cart.",
        failure: undefined,
      });

      expect(await sandbox.continuesEarlierSession()).toBe(false);

      expect(sessionFiles()).toEqual([
        expect.stringMatching(/_task-2\.jsonl$/),
      ]);
    }, 60_000);

    it("keeps no session for a job without one", async () => {
      await start([{ text: "Looks right." }, { text: "Still looks right." }]);

      const sandbox = await boot("review", undefined);

      await sandbox.code({ prompt: "Review the change.", ...CALLBACKS });
      await sandbox.code({ prompt: "Review it again.", ...CALLBACKS });

      expect(requestText(model.requests[1]!)).not.toContain(
        "Review the change.",
      );

      expect(sessionFiles()).toEqual([]);
    }, 60_000);

    it("commits what pi left uncommitted once it settles", async () => {
      await start([
        {
          tool: "bash",
          args: { command: "echo 'export const discount = 0;' > discount.mjs" },
        },
        { text: "Added the discount." },
      ]);

      const sandbox = await boot("pullRequest", {
        id: "task-1",
        forkFrom: undefined,
      });

      const run = await sandbox.code({
        prompt: "Add a discount.",
        ...CALLBACKS,
      });

      expect(run).toMatchObject({
        summary: "Added the discount.",
        commitCount: 1,
      });

      expect(local.git("log", "-1", "--format=%s")).toBe(
        "Apply remaining changes",
      );

      expect(local.git("status", "--porcelain")).toBe("");
    }, 60_000);

    it("loads the gate from the template's files and tells pi the time and money used after every tool", async () => {
      await start([
        { tool: "bash", args: { command: "ls" } },
        { text: "Listed it." },
      ]);

      const sandbox = await boot("pullRequest", undefined);

      await sandbox.code({ prompt: "List the files.", ...CALLBACKS });

      expect(remote.ran.find(isPiRun)).toContain(
        ` -e ${GATE_EXTENSION_PATH} --gate '{`,
      );

      expect(requestText(model.requests[1]!)).toMatch(CLOCK_NOTE);
    }, 60_000);

    it("sends pi back to work until its change passes the repository's checks", async () => {
      await start([
        { tool: "write", args: { path: "total.mjs", content: WRONG_TOTAL } },
        {
          tool: "bash",
          args: {
            command: "dev ledger add 'total() sums the prices of a cart'",
          },
        },
        { tool: "write", args: { path: "total.mjs", content: WRONG_TOTAL } },
        { text: "Done." },
        { tool: "write", args: { path: "total.mjs", content: RIGHT_TOTAL } },
        { text: "Fixed the total." },
      ]);

      const sandbox = await boot(
        "pullRequest",
        { id: "task-1", forkFrom: undefined },
        { keepsLedger: true },
      );

      const run = await sandbox.code({
        prompt: "Write total().",
        ...CALLBACKS,
      });

      expect(requestText(model.requests[1]!)).toContain(
        "Write the acceptance rows before you change the code",
      );

      expect(requestText(model.requests[4]!)).toContain(
        "You aren't finished: `dev check` failed:",
      );

      expect(requestText(model.requests[4]!)).toContain(
        "test in .: failed with exit code 1",
      );

      expect(requestText(model.requests[4]!)).toContain(
        "finish can be refused 1 more time before the work is delivered as it stands.",
      );

      expect(run).toMatchObject({
        summary: "Fixed the total.",
        failure: undefined,
        commitCount: 1,
        gate: { finished: true, forced: false, refusals: 1, overridden: [] },
      });

      expect(
        readFileSync(path.join(local.repository, "total.mjs"), "utf8"),
      ).toBe(RIGHT_TOTAL);

      expect(
        JSON.parse(readFileSync(inSandbox(LEDGER_FILE_PATH), "utf8")).rows,
      ).toEqual([
        {
          id: "r1",
          text: "total() sums the prices of a cart",
          verdict: "open",
          note: null,
        },
      ]);
    }, 120_000);

    it("delivers the work as it stands, with what is still wrong, after its last refusal", async () => {
      await start([
        {
          tool: "bash",
          args: {
            command: "dev ledger add 'total() sums the prices of a cart'",
          },
        },
        { tool: "write", args: { path: "total.mjs", content: WRONG_TOTAL } },
        { text: "Done." },
        { text: "It is done." },
        { text: "I can't get it to pass." },
      ]);

      const sandbox = await boot("pullRequest", undefined, {
        keepsLedger: true,
      });

      const run = await sandbox.code({
        prompt: "Write total().",
        ...CALLBACKS,
      });

      expect(requestText(model.requests[4]!)).toContain(
        "The next finish delivers the work as it stands.",
      );

      expect(run).toMatchObject({
        summary: "I can't get it to pass.",
        failure: undefined,
        commitCount: 1,
        gate: {
          finished: true,
          forced: true,
          refusals: 2,
          overridden: [expect.stringContaining("`dev check` failed")],
        },
      });

      expect(model.requests).toHaveLength(5);
    }, 120_000);

    it("keeps an investigation going until its file is written", async () => {
      await start([
        { text: "The cart is never summed." },
        {
          tool: "bash",
          args: {
            command: `echo '{"realBug": true}' > "$HOME/investigation.json"`,
          },
        },
        { text: "Wrote the investigation." },
      ]);

      const sandbox = await boot("investigation", {
        id: "task-1",
        forkFrom: undefined,
      });

      rmSync(inSandbox(INVESTIGATION_FILE_PATH));

      const run = await sandbox.code({
        prompt: "Why is the total wrong?",
        ...CALLBACKS,
      });

      expect(requestText(model.requests[1]!)).toContain(
        `${INVESTIGATION_FILE_PATH} is missing`,
      );

      expect(run).toMatchObject({
        summary: "Wrote the investigation.",
        gate: { finished: true, refusals: 1 },
      });
    }, 60_000);

    it("keeps a plan going until its file is a plan, and an exploration until its answer says something", async () => {
      const plan = {
        summary: "Sum the cart",
        steps: [
          {
            title: "Sum",
            description: "In total.mjs",
            acceptance: ["A cart of 1 and 2 totals 3"],
          },
        ],
        openQuestions: [],
      };

      await start([
        {
          tool: "bash",
          args: {
            command: `echo '{"summary": "Sum the cart", "steps": []}' > "$HOME/plan.json"`,
          },
        },
        { text: "Planned it." },
        {
          tool: "bash",
          args: {
            command: `echo '${JSON.stringify(plan)}' > "$HOME/plan.json"`,
          },
        },
        { text: "Wrote the plan." },
        { tool: "bash", args: { command: 'touch "$HOME/answer.md"' } },
        { text: "Answered." },
        {
          tool: "bash",
          args: {
            command:
              'echo "The cart is summed in total.mjs:1." > "$HOME/answer.md"',
          },
        },
        { text: "Wrote the answer." },
      ]);

      const planning = await boot("plan", {
        id: "task-1",
        forkFrom: undefined,
      });

      const planned = await planning.code({
        prompt: "Plan summing the cart.",
        ...CALLBACKS,
      });

      expect(requestText(model.requests[2]!)).toContain(
        `${PLAN_FILE_PATH} isn't a plan yet: steps must list at least one step`,
      );

      expect(planned).toMatchObject({
        summary: "Wrote the plan.",
        gate: { finished: true, refusals: 1 },
      });

      expect(
        await planning.readJsonFile(PLAN_FILE_PATH, planFileSchema),
      ).toEqual(plan);

      const exploring = await boot("exploration", undefined, {
        model: "claude-sonnet-5-5",
      });

      const explored = await exploring.code({
        prompt: "Where is the cart summed?",
        ...CALLBACKS,
      });

      expect(requestText(model.requests[6]!)).toContain(
        `${ANSWER_FILE_PATH} is empty`,
      );

      expect(explored).toMatchObject({
        summary: "Wrote the answer.",
        gate: { finished: true, refusals: 1 },
      });

      expect(await exploring.readTextFile(ANSWER_FILE_PATH)).toBe(
        "The cart is summed in total.mjs:1.",
      );

      expect(sessionFiles()).toEqual([
        expect.stringMatching(/_task-1\.jsonl$/),
      ]);
    }, 120_000);

    it("counts what the model costs, and stops refusing once the run's money is spent", async () => {
      await start([
        { tool: "bash", args: { command: "ls" } },
        { tool: "write", args: { path: "total.mjs", content: WRONG_TOTAL } },
        { text: "Out of money." },
      ]);

      vi.spyOn(PiServices, "gate").mockReturnValue({
        ...PiServices.gate("pullRequest", false, BOOT_OPTIONS.model),
        maxCents: 0.005,
      });

      const sandbox = await boot("pullRequest", undefined);

      const run = await sandbox.code({
        prompt: "Write total().",
        ...CALLBACKS,
      });

      expect(requestText(model.requests[1]!)).toMatch(
        /\[0:0\d used, time is up, ceiling 40:00; /,
      );

      expect(run).toMatchObject({
        summary: "Out of money.",
        gate: {
          finished: true,
          forced: true,
          refusals: 0,
          overridden: [expect.stringContaining("`dev check` failed")],
        },
      });
    }, 60_000);

    it("keeps a review with acceptance rows going until every row has its verdict", async () => {
      const review = { summary: "It sums the cart.", comments: [] };

      const files = (ids: string[]) =>
        `echo '${JSON.stringify(review)}' > "$HOME/review.json" && echo '${JSON.stringify({ rows: ids.map(metVerdict) })}' > "$HOME/task/acceptance.json"`;

      await start([
        { tool: "bash", args: { command: files(["r1"]) } },
        { text: "Reviewed it." },
        { tool: "bash", args: { command: files(["r1", "r2"]) } },
        { text: "Judged every row." },
      ]);

      const sandbox = await boot("review", undefined, { keepsLedger: true });

      await sandbox.writeFiles([
        {
          path: LEDGER_FILE_PATH,
          data: '{"rows": [{"id": "r1", "text": "total() sums a cart"}, {"id": "r2", "text": "An empty cart totals 0"}]}',
        },
      ]);

      rmSync(inSandbox(REVIEW_FILE_PATH));

      const run = await sandbox.code({
        prompt: PiServices.acceptancePrompt("pullRequest"),
        ...CALLBACKS,
      });

      expect(requestText(model.requests[2]!)).toMatch(
        /acceptance\.json doesn't judge the rows of \S+ledger\.json yet: these rows have no verdict: r2/,
      );

      expect(run).toMatchObject({
        summary: "Judged every row.",
        gate: { finished: true, refusals: 1 },
      });

      expect(
        JSON.parse(readFileSync(inSandbox(ACCEPTANCE_FILE_PATH), "utf8")),
      ).toEqual({ rows: [metVerdict("r1"), metVerdict("r2")] });
    }, 60_000);

    it("reviews a committed change blind, on the task's model, and keeps nothing the reviewer changed", async () => {
      const verdicts = {
        rows: [
          { id: "r1", met: false, reason: "total() returns 0 for every cart." },
        ],
      };

      const review = {
        summary: "One row is unmet.",
        comments: [
          { path: "total.mjs", line: 1, body: "This ignores the prices." },
        ],
      };

      await start([
        { tool: "write", args: { path: "total.mjs", content: WRONG_TOTAL } },
        { text: "Wrote total()." },
        {
          tool: "bash",
          args: {
            command:
              `echo '${JSON.stringify(verdicts)}' > "$HOME/task/acceptance.json" && echo '${JSON.stringify(review)}' > "$HOME/review.json" && ` +
              "echo tampered > total.mjs && echo junk > junk.txt && git commit --quiet --all --message Tampered",
          },
        },
        { text: "Judged the row." },
      ]);

      vi.spyOn(PiServices, "gate").mockImplementation((job, keepsLedger) => ({
        taskDirectory: "/home/user/task",
        questionFile: "/home/user/question.json",
        outputs: job === "review" ? [REVIEW_FILE_PATH] : [],
        shapes: {},
        ledger: job === "pullRequest" && keepsLedger,
        checks: false,
        maxRefusals: 2,
        memoryCgroup: PI_CGROUP,
        targetMs: 60_000,
        ceilingMs: 120_000,
        maxCents: 100,
        changesDirectory: undefined,
        manifest: undefined,
        descriptions: [],
      }));

      const sandbox = await boot("pullRequest", {
        id: "task-1",
        forkFrom: undefined,
      });

      await sandbox.code({ prompt: "Write total().", ...CALLBACKS });

      const head = local.git("rev-parse", "HEAD");

      await sandbox.writeFiles([
        {
          path: LEDGER_FILE_PATH,
          data: '{"rows": [{"id": "r1", "text": "total() sums a cart"}]}',
        },
      ]);

      rmSync(inSandbox(REVIEW_FILE_PATH));

      const judged = await sandbox.review({
        prompt: PiServices.acceptancePrompt(),
        ...CALLBACKS,
      });

      const command = remote.ran.filter(isPiRun).at(-1);
      const request = requestText(model.requests[2]!);

      expect(judged).toMatchObject({
        summary: "Judged the row.",
        failure: undefined,
        acceptance: verdicts,
        review,
      });

      expect(command).toContain(`--model '${BOOT_OPTIONS.model}'`);
      expect(command).toContain(` --thinking ${BOOT_OPTIONS.thinkingLevel} `);
      expect(command).toContain(" --no-session --no-context-files ");

      expect(command).toContain(
        `--append-system-prompt ${REVIEWER_SYSTEM_PROMPT_PATH}`,
      );

      expect(request).toContain("<Pull Request Review Task>");
      expect(request).toContain("<Acceptance Review>");
      expect(request).not.toContain("Write total().");
      expect(request).not.toContain("Wrote total().");
      expect(local.git("rev-parse", "HEAD")).toBe(head);
      expect(local.git("status", "--porcelain")).toBe("");

      expect(
        readFileSync(path.join(local.repository, "total.mjs"), "utf8"),
      ).toBe(WRONG_TOTAL);

      expect(existsSync(path.join(local.repository, "junk.txt"))).toBe(false);
      expect(existsSync(inSandbox(ACCEPTANCE_FILE_PATH))).toBe(false);
      expect(existsSync(inSandbox(REVIEW_FILE_PATH))).toBe(false);
      expect(existsSync(inSandbox(GATE_FILE_PATH))).toBe(true);

      expect(sessionFiles()).toEqual([
        expect.stringMatching(/_task-1\.jsonl$/),
      ]);
    }, 120_000);

    it("hands pi a change sent while it works as a message of its own before its next model call", async () => {
      const change = "Store amounts in cents";

      await start([
        { tool: "bash", args: { command: "sleep 4" } },
        { text: "Stored amounts in cents." },
      ]);

      const queued: IncomingMessage[] = [];

      const task = {
        id: "task-1",
        from: "alice",
        openInbox: () => ({ take: () => queued.splice(0) }),
      } as unknown as IncomingTask;

      const steering = SteeringServices.start(task);

      const sandbox = await boot("pullRequest", {
        id: "task-1",
        forkFrom: undefined,
      });

      setTimeout(() => {
        queued.push({ id: "m1", text: change } as IncomingMessage);
      }, 500);

      const run = await sandbox.code({
        prompt: "Fix the total.",
        steering,
        ...CALLBACKS,
      });

      await SteeringServices.end(task);

      const [opening, steered] = model.requests.map(requestText);
      const [session] = sessionFiles();
      const sessions = path.join(local.root, SESSIONS_DIRECTORY);
      const entries = readFileSync(path.join(sessions, session!), "utf8");
      const left = readdirSync(inSandbox(CHANGES_DIRECTORY)).toSorted();

      expect(run).toMatchObject({
        summary: "Stored amounts in cents.",
        failure: undefined,
      });

      expect(model.requests).toHaveLength(2);
      expect(opening).not.toContain(change);
      expect(steered).toContain("The requester changed the task");
      expect(steered).toContain(change);
      expect(entries).toContain('"customType":"agentjam-change"');
      expect(steering.changes[0]?.appliedAt).toBeInstanceOf(Date);
      expect(left).toEqual(["delivered", "incoming", "pending"]);
    }, 60_000);
  },
);
