import { Workbench } from "@agentjam/lib-harness";
import { DEFAULT_MODEL, type SupportedModel } from "@agentjam/lib-models";
import { stubSandbox } from "@agentjam/lib-testing";
import { TaskRejectedError, type Agent } from "@agentjam/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME, WHITE_BOX_SKILL_NAME } from "../src/agent/constants.js";
import { whiteBoxReview } from "../src/agent/skills/whiteBoxReview.js";
import {
  CODER_AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../src/fixes/constants.js";
import { FollowUpServices } from "../src/followUps/services.js";
import { MAX_ARCHIVE_BYTES } from "../src/github/constants.js";
import { GuideServices } from "../src/guides/services.js";
import {
  OUTPUTS_DIR,
  PROJECT_DIR,
  REDACTED,
  SCANNED_SECRETS_FILE,
  SKILLS_DIR,
  UPLOADS_DIR,
} from "../src/sandbox/constants.js";
import {
  ARCHIVE_FILE_NAME,
  SCAN_COMMAND,
  UNPACK_COMMAND,
  WHITE_BOX_BUDGET,
} from "../src/whitebox/constants.js";
import { WhiteBoxServices } from "../src/whitebox/services.js";
import type { CodeFinding } from "../src/whitebox/types.js";
import {
  attachedFile,
  bashStep,
  connectSecurity,
  createMockModels,
  fakeTask,
  promptOf,
  stubGitHub,
  toolCallStep,
  type MockModels,
} from "./fakes.js";

const REPOSITORY = "acme/shop";

const TOKEN = "gho_requester_token";

const ARCHIVE = new Uint8Array([31, 139, 8, 0]);

// WARNING: the key is split, as in tests/python, so no secret scanner reads this file as holding one.
const FAKE_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

const LEADS =
  "1 result(s) from the static analysers, in static.json. Each is a lead to read, not a finding.\n" +
  "- high bandit B602 app/run.py:5 subprocess call with shell=True identified";

const REVIEW =
  "# Code review of acme/shop\n\n### C-001: A command is run through a shell";

const SHELL_CALL: CodeFinding = {
  id: "C-001",
  title: "A command is run through a shell",
  severity: "high",
  cwe: 78,
  file: "app/run.py",
  line: 5,
  why: "The request's name reaches a shell unescaped.",
  fix: "Pass the arguments as a list, without a shell.",
};

const RUN_PY = [
  "import subprocess",
  "",
  "def run(request):",
  "    name = request.args['name']",
  "    subprocess.call('ls ' + name, shell=True)",
  "",
].join("\n");

const FINDINGS_FILE = `${PROJECT_DIR}/code-findings.json`;

const NO_LOGIN = {
  requiresLogin: false,
  reason: "The code is read, not signed in to.",
};

const owned = (admin: boolean | undefined) => ({
  full_name: REPOSITORY,
  default_branch: "main",
  ...(admin === undefined ? {} : { permissions: { admin } }),
});

const stubReview = ({
  findings = [SHELL_CALL],
  problems = [] as string[],
  secrets = [] as string[],
} = {}) => {
  const sandbox = stubSandbox();
  const unhandedIn = [...problems];

  sandbox.files.set(FINDINGS_FILE, JSON.stringify(findings));
  sandbox.files.set(`${PROJECT_DIR}/repo/app/run.py`, RUN_PY);

  sandbox.on(/^sec code scan/, () => {
    sandbox.files.set(SCANNED_SECRETS_FILE, JSON.stringify(secrets));

    return { output: LEADS };
  });

  sandbox.on(/^sec code report --check/, () => {
    const problem = unhandedIn.shift();

    return problem === undefined ? {} : { exitCode: 1, output: `- ${problem}` };
  });

  sandbox.on(/^sec code review/, (script) => {
    const verdicts = new Map(
      [...script.matchAll(/sec code review '([^']+)' (pass|fail)/g)].map(
        ([, id, verdict]) => [id, verdict === "pass"],
      ),
    );

    const recorded = (
      JSON.parse(String(sandbox.files.get(FINDINGS_FILE))) as CodeFinding[]
    ).map((finding) =>
      verdicts.has(finding.id)
        ? { ...finding, confirmed: verdicts.get(finding.id) }
        : finding,
    );

    sandbox.files.set(FINDINGS_FILE, JSON.stringify(recorded));

    return {};
  });

  sandbox.on(/^sec code report --repository/, () => {
    sandbox.files.set(`${PROJECT_DIR}/code-review.md`, REVIEW);
    sandbox.files.set(`${PROJECT_DIR}/static.json`, '{"results":[]}');

    return {};
  });

  return sandbox;
};

const reviewTask = (
  openPullRequest: boolean,
  model: SupportedModel = DEFAULT_MODEL,
) =>
  Object.assign(
    fakeTask("Test my shop", { repository: REPOSITORY, openPullRequest, model })
      .task,
    { credentials: vi.fn(async () => TOKEN) },
  );

const validateInput = async (input: object) =>
  whiteBoxReview.input!["~standard"].validate(input);

let models: MockModels;

const performReview = (
  task: ReturnType<typeof reviewTask>,
  propose: (...args: unknown[]) => unknown = vi.fn(),
) =>
  whiteBoxReview.perform!(task, {
    modelFor: models.modelFor,
    loginCheckModel: models.model,
    agent: { propose } as unknown as Agent,
  });

const pickDelegates = (openPullRequest?: boolean) => {
  const { delegates } = whiteBoxReview;

  const proposal = {
    skill: WHITE_BOX_SKILL_NAME,
    from: "alice",
    principal: "owner@example.com",
    text: "Review my shop's code",
    input: { repository: REPOSITORY, model: DEFAULT_MODEL, openPullRequest },
    attachments: [],
  };

  return typeof delegates === "function"
    ? delegates(proposal, {} as unknown as Agent)
    : delegates;
};

describe("White-Box Review", () => {
  beforeEach(() => {
    models = createMockModels(() => NO_LOGIN);
  });

  it("reads the repository in a sandbox with no network, which the requester's token never enters", async () => {
    const sandbox = stubReview();
    const { task, delivered } = fakeTask("Review my shop's code");

    const requested = stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    const review = await WhiteBoxServices.review(models.model, task, TOKEN, {
      repository: REPOSITORY,
    });

    expect(vi.mocked(Workbench.prototype.open).mock.calls).toEqual([
      [
        "task-1",
        undefined,
        expect.objectContaining({
          tags: expect.objectContaining({ repository: "acme/shop" }),
        }),
      ],
    ]);

    expect(requested.map(({ pathname }) => pathname)).toEqual([
      "/repos/acme/shop",
      "/repos/acme/shop/tarball/main",
    ]);

    expect(sandbox.files.get(`${PROJECT_DIR}/${ARCHIVE_FILE_NAME}`)).toEqual(
      ARCHIVE,
    );

    expect(sandbox.commands.slice(0, 2)).toEqual([
      UNPACK_COMMAND,
      SCAN_COMMAND,
    ]);

    expect(sandbox.commands.join("\n")).not.toContain(TOKEN);

    expect([...sandbox.files.values()].map(String).join("\n")).not.toContain(
      TOKEN,
    );

    expect(sandbox.commands.join("\n")).not.toMatch(
      /lockdown|preflight|sec (map|check|scope)/,
    );

    expect(review).toMatchObject({
      reviewed: { repository: REPOSITORY, branch: "main" },
      confirmed: [{ ...SHELL_CALL, confirmed: true }],
      report: REVIEW,
    });

    expect(delivered.map(({ name }) => name)).toEqual([
      "code-review.md",
      "code-findings.json",
      "static.json",
    ]);

    expect(Workbench.prototype.close).toHaveBeenCalledOnce();
  });

  it("delivers the text files the director put in its outputs after the review, without the secrets the scan found", async () => {
    const secret = ["sk_live", "0123456789"].join("_");
    const sandbox = stubReview({ secrets: [secret] });
    const { task, delivered } = fakeTask("Review my shop's code");

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    sandbox.files.set(`${OUTPUTS_DIR}/call-graph.md`, `Uses ${secret}.`);

    await WhiteBoxServices.review(models.model, task, TOKEN, {
      repository: REPOSITORY,
    });

    expect(delivered.map(({ name }) => name)).toEqual([
      "code-review.md",
      "code-findings.json",
      "static.json",
      "call-graph.md",
    ]);

    expect(delivered.at(-1)!.text).not.toContain(secret);
  });

  it("takes over the earlier review's sandbox of the same archive without unpacking it again, and copies the requester's files beside it", async () => {
    const sandbox = stubReview();
    const { task } = fakeTask("Review my shop's code");

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    vi.spyOn(FollowUpServices, "earlierReview").mockResolvedValue({
      taskId: "earlier-task",
      resumed: false,
      steps: 2,
      input: { repository: REPOSITORY },
      messages: [{ role: "user", content: "Review the login code" }],
    });

    const adopt = vi
      .mocked(Workbench.prototype.adopt)
      .mockResolvedValue({ ...sandbox.workspace, keepable: true });

    const keep = vi.spyOn(Workbench.prototype, "keep").mockResolvedValue(true);

    await WhiteBoxServices.review(models.model, task, TOKEN, {
      repository: REPOSITORY,
      attachments: [attachedFile("Admins can reset passwords", "threats.md")],
    });

    const prompt = promptOf(models.director);

    expect(adopt).toHaveBeenCalledWith(
      "task-1",
      "earlier-task",
      "task-1",
      expect.objectContaining({
        tags: {
          repository: REPOSITORY,
          branch: "main",
          archive: expect.any(String),
        },
      }),
    );

    expect(sandbox.commands).not.toContain(UNPACK_COMMAND);
    expect(sandbox.commands).toContain(SCAN_COMMAND);
    expect(sandbox.files.has(`${UPLOADS_DIR}/threats.md`)).toBe(true);
    expect(prompt).toContain("../uploads/threats.md");
    expect(prompt).toContain("files it wrote are still in your workspace");
    expect(keep).toHaveBeenCalledOnce();
  });

  it("gives the model the analysers' results as leads, only the code review skill, and rules against running the code", async () => {
    const sandbox = stubReview();

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/release/2.0": ARCHIVE,
    });

    const { task } = fakeTask("Review my shop's code");

    const { reviewed } = await WhiteBoxServices.review(
      models.model,
      task,
      TOKEN,
      {
        repository: REPOSITORY,
        branch: "release/2.0",
        instructions: "Start with the checkout code.",
      },
    );

    const prompt = promptOf(models.director);

    const uploaded = [...sandbox.files.keys()].filter((path) =>
      path.startsWith(`${SKILLS_DIR}/`),
    );

    expect(reviewed.branch).toBe("release/2.0");
    expect(prompt).toContain("high bandit B602 app/run.py:5");
    expect(prompt).toContain("Start with the checkout code.");
    expect(prompt).toContain("Never run the repository's code");
    expect(prompt).toContain("It has no network");
    expect(prompt).not.toContain(TOKEN);
    expect(uploaded).toEqual([`${SKILLS_DIR}/secure-code-review/SKILL.md`]);

    expect(
      (await GuideServices.skills()).map(({ name }) => name),
    ).not.toContain("secure-code-review");
  });

  it.each([
    ["only reads it", owned(false)],
    ["is anonymous to it", owned(undefined)],
  ])(
    "refuses a repository whose requester %s, before anything is downloaded",
    async (_case, repository) => {
      stubReview();

      const requested = stubGitHub({
        "/repos/acme/shop": repository,
        "/repos/acme/shop/tarball/main": ARCHIVE,
      });

      const { task } = fakeTask();

      await expect(
        WhiteBoxServices.review(models.model, task, TOKEN, {
          repository: REPOSITORY,
        }),
      ).rejects.toThrow(
        /Only a repository you own or administer can be reviewed/,
      );

      expect(requested).toHaveLength(1);
      expect(Workbench.prototype.open).not.toHaveBeenCalled();
      expect(models.director.doGenerateCalls).toHaveLength(0);
    },
  );

  it("refuses a repository the requester's account can't read, and one too large to review", async () => {
    stubReview();
    stubGitHub({});

    const { task } = fakeTask();

    await expect(
      WhiteBoxServices.review(models.model, task, TOKEN, {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow(
      /acme\/shop can't be read with the GitHub account you connected/,
    );

    vi.stubGlobal("fetch", async (input: string | URL) =>
      String(input).includes("tarball")
        ? new Response(ARCHIVE, {
            headers: { "content-length": String(MAX_ARCHIVE_BYTES + 1) },
          })
        : Response.json(owned(true)),
    );

    await expect(
      WhiteBoxServices.review(models.model, task, TOKEN, {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow(/too large to review/);

    expect(Workbench.prototype.open).not.toHaveBeenCalled();
  });

  it("runs no model when the repository can't be unpacked, and still closes the sandbox", async () => {
    const sandbox = stubReview();

    sandbox.on(/^sec code unpack/, () => ({
      exitCode: 2,
      output: "sec: The repository's archive couldn't be unpacked",
    }));

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    const { task, delivered } = fakeTask();

    await expect(
      WhiteBoxServices.review(models.model, task, TOKEN, {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow(/nothing was reviewed/);

    expect(models.director.doGenerateCalls).toHaveLength(0);
    expect(delivered).toEqual([]);
    expect(Workbench.prototype.close).toHaveBeenCalledOnce();
  });

  it("tells a model that hands in too early what is missing, and takes the review when it is there", async () => {
    stubReview({ problems: ["summary.md is missing"] });

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    models = createMockModels(() => NO_LOGIN, {
      steps: [
        toolCallStep("finish"),
        bashStep("echo read > summary.md"),
        toolCallStep("finish"),
      ],
    });

    const { task, delivered } = fakeTask();

    await WhiteBoxServices.review(models.model, task, TOKEN, {
      repository: REPOSITORY,
    });

    expect(promptOf(models.director, 1)).toContain(
      "The review can't be handed in yet",
    );

    expect(promptOf(models.director, 1)).toContain("summary.md is missing");
    expect(models.director.doGenerateCalls).toHaveLength(3);
    expect(delivered).toHaveLength(3);
  });

  it("shows the model no secret the scan found in the repository, whichever tool it reads it with", async () => {
    const sandbox = stubReview({
      secrets: [FAKE_KEY],
      problems: [`summary.md quotes ${FAKE_KEY}`],
    });

    sandbox.on(/^cat repo\/settings.py/, () => ({
      output: `AWS_ACCESS_KEY_ID = "${FAKE_KEY}"`,
    }));

    sandbox.files.set(
      `${PROJECT_DIR}/repo/settings.py`,
      `AWS_ACCESS_KEY_ID = "${FAKE_KEY}"\n`,
    );

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    models = createMockModels(() => NO_LOGIN, {
      steps: [
        bashStep("cat repo/settings.py"),
        toolCallStep("view", { path: "repo/settings.py" }),
        toolCallStep("finish"),
        toolCallStep("finish"),
      ],
    });

    await WhiteBoxServices.review(models.model, fakeTask().task, TOKEN, {
      repository: REPOSITORY,
    });

    const prompts = [1, 2, 3].map((call) => promptOf(models.director, call));

    expect(prompts.every((prompt) => prompt.includes(REDACTED))).toBe(true);
    expect(prompts.join("\n")).not.toContain(FAKE_KEY);
  });

  it("has the coder agent open a pull request for the findings, through its Implement Change skill, on the review's model", async () => {
    stubReview();

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    const task = reviewTask(true, "gpt-6.2-sol");

    const result = vi.fn(async () => [
      { type: "text", text: "Opened https://github.com/acme/shop/pull/7" },
    ]);

    const propose = vi.fn(async () => ({ result }));
    const output = await performReview(task, propose);

    const [agentName, prompt, options] = propose.mock.calls[0] as unknown as [
      string,
      string,
      object,
    ];

    expect(agentName).toBe(CODER_AGENT_NAME);

    expect(options).toEqual({
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      input: {
        repository: REPOSITORY,
        baseBranch: "main",
        model: "gpt-6.2-sol",
      },
      signal: task.signal,
    });

    expect(models.chosen).toEqual(["gpt-6.2-sol"]);
    expect(prompt).toContain("C-001: A command is run through a shell");
    expect(prompt).not.toContain(TOKEN);

    expect(output).toMatchObject({
      content: "Opened https://github.com/acme/shop/pull/7",
    });

    expect(await pickDelegates(true)).toEqual([
      { agent: CODER_AGENT_NAME, skill: IMPLEMENT_CHANGE_SKILL_NAME },
    ]);

    expect(await pickDelegates()).toEqual([]);
  });

  it("has a reviewer shown only each finding and the code it cites judge it, once the model is done", async () => {
    const committed = {
      ...SHELL_CALL,
      id: "C-002",
      title: "An AWS key is committed",
      file: "app/settings.py",
      line: 1,
    };

    const outside = {
      ...SHELL_CALL,
      id: "C-003",
      title: "A finding edited to cite a file outside the repository",
      file: "../scanned-secrets.json",
      line: 1,
    };

    const sandbox = stubReview({
      findings: [SHELL_CALL, committed, outside],
      secrets: [FAKE_KEY],
    });

    sandbox.files.set(
      `${PROJECT_DIR}/repo/app/settings.py`,
      `AWS_ACCESS_KEY_ID = "${FAKE_KEY}"\n`,
    );

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    const review = await WhiteBoxServices.review(
      models.model,
      fakeTask("Review my shop's code").task,
      TOKEN,
      {
        repository: REPOSITORY,
      },
    );

    const shown = promptOf(models.reviewer);

    const recording = sandbox.commands.findIndex((command) =>
      command.startsWith("sec code review"),
    );

    const rendering = sandbox.commands.findIndex((command) =>
      command.startsWith("sec code report --repository"),
    );

    expect(shown).toContain("5:     subprocess.call('ls ' + name, shell=True)");
    expect(shown).toContain("The request's name reaches a shell unescaped.");
    expect(shown).toContain(`AWS_ACCESS_KEY_ID = \\"${REDACTED}\\"`);
    expect(shown).not.toContain(FAKE_KEY);

    expect(shown).toContain(
      "../scanned-secrets.json couldn't be read, so no code is shown.",
    );

    expect(shown).not.toContain("high bandit B602");
    expect(shown).not.toContain("Review my shop's code");

    expect(sandbox.commands[recording]).toMatch(
      /^sec code review 'C-001' pass --note '.+' && sec code review 'C-002' pass --note '.+' && sec code review 'C-003' pass/,
    );

    expect(recording).toBeGreaterThan(-1);
    expect(recording).toBeLessThan(rendering);

    expect(review.confirmed.map(({ id }) => id)).toEqual([
      "C-001",
      "C-002",
      "C-003",
    ]);
  });

  it("reports a finding the reviewer doesn't confirm as not confirmed, and sends only the confirmed ones for a fix", async () => {
    const blank = {
      ...SHELL_CALL,
      id: "C-002",
      title: "A blank line runs a shell",
      line: 2,
    };

    const sandbox = stubReview({ findings: [SHELL_CALL, blank] });

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    models = createMockModels(() => NO_LOGIN, {
      review: () => ({
        rows: [
          {
            id: "C-001",
            seen: "Line 5 passes the name to a shell.",
            pass: true,
            note: "",
          },
          {
            id: "C-002",
            seen: "Line 2 is blank.",
            pass: false,
            note: "Nothing there runs a shell.",
          },
        ],
        remarks: [],
      }),
    });

    const result = vi.fn(async () => [
      { type: "text", text: "Opened https://github.com/acme/shop/pull/7" },
    ]);

    const propose = vi.fn(async () => ({ result }));

    await performReview(reviewTask(true), propose);

    const [, prompt] = propose.mock.calls[0] as unknown as [string, string];

    const recorded = JSON.parse(
      String(sandbox.files.get(FINDINGS_FILE)),
    ) as CodeFinding[];

    expect(sandbox.commands).toContainEqual(
      expect.stringContaining(
        "sec code review 'C-002' fail --note 'Line 2 is blank. Nothing there runs a shell.'",
      ),
    );

    expect(recorded.map(({ id, confirmed }) => [id, confirmed])).toEqual([
      ["C-001", true],
      ["C-002", false],
    ]);

    expect(prompt).toContain("C-001: A command is run through a shell");
    expect(prompt).toContain("Pass the arguments as a list, without a shell.");
    expect(prompt).not.toContain("C-002");
  });

  it("reports every finding as not confirmed when the reviewer never gives a verdict, and opens no pull request", async () => {
    const sandbox = stubReview();

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    models = createMockModels(() => NO_LOGIN, {
      review: () => ({ rows: [], remarks: [] }),
    });

    const propose = vi.fn();

    expect(await performReview(reviewTask(true), propose)).toMatchObject({
      content: "No pull request was opened: the review confirmed no findings.",
    });

    expect(sandbox.commands).toContainEqual(
      expect.stringMatching(
        /^sec code review 'C-001' fail --note 'The reviewer gave no verdict on it in 3 attempts.'$/,
      ),
    );

    expect(models.reviewer.doGenerateCalls).toHaveLength(6);
    expect(propose).not.toHaveBeenCalled();
  });

  it("opens no pull request when the review confirmed nothing, or when none was asked for", async () => {
    stubReview({ findings: [] });

    stubGitHub({
      "/repos/acme/shop": owned(true),
      "/repos/acme/shop/tarball/main": ARCHIVE,
    });

    const propose = vi.fn();

    expect(await performReview(reviewTask(true), propose)).toMatchObject({
      content: "No pull request was opened: the review confirmed no findings.",
    });

    models = createMockModels(() => NO_LOGIN);

    expect(await performReview(reviewTask(false), propose)).toBeUndefined();

    expect(propose).not.toHaveBeenCalled();
  });

  it("runs once per task, and takes only a repository and branch that are safe in a path", async () => {
    const { requester, close } = await connectSecurity(models.modelFor);

    await expect(
      requester.schedule(AGENT_NAME, "Review my shop's code", {
        skill: WHITE_BOX_SKILL_NAME,
        input: { repository: REPOSITORY },
        cron: { expression: "0 3 * * *" },
      }),
    ).rejects.toThrow(TaskRejectedError);

    await close();

    expect(
      await validateInput({ repository: "acme/shop", branch: "release/2.0" }),
    ).toHaveProperty("value");

    for (const unsafe of [
      { repository: "acme" },
      { repository: "acme/shop/../../user" },
      { repository: "acme/shop?x=1" },
      { repository: "acme/shop", branch: "../../../user" },
      { repository: "acme/shop", branch: "main; curl example.com" },
    ]) {
      expect(
        await validateInput(unsafe),
        JSON.stringify(unsafe),
      ).toHaveProperty("issues");
    }
  });

  it("reviews on the model its input chose, which defaults to gpt-6.1-sol", async () => {
    expect(await validateInput({ repository: REPOSITORY })).toMatchObject({
      value: { model: "gpt-6.1-sol" },
    });

    expect(
      await validateInput({ repository: REPOSITORY, model: "claude-opus-5-5" }),
    ).toMatchObject({ value: { model: "claude-opus-5-5" } });

    expect(
      await validateInput({ repository: REPOSITORY, model: "gpt-3" }),
    ).toHaveProperty("issues");
  });

  it("rejects a model whose provider has no API key", async () => {
    const { requester, close } = await connectSecurity(models.modelFor);

    await expect(
      requester.propose(AGENT_NAME, "Review my shop's code", {
        skill: WHITE_BOX_SKILL_NAME,
        input: { repository: REPOSITORY, model: "claude-sonnet-5-5" },
      }),
    ).rejects.toThrow(
      "claude-sonnet-5-5 isn't available right now. Choose another model",
    );

    await close();
  });

  it("gives a review a target time under its ceiling, and a cost ceiling", () => {
    expect(WHITE_BOX_BUDGET.targetMs).toBeLessThan(WHITE_BOX_BUDGET.ceilingMs);
    expect(WHITE_BOX_BUDGET.maxCents).toBeGreaterThan(0);
  });
});
