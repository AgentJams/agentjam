import { Workbench } from "@agentjam/lib-harness";
import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  attachment,
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type Artifact,
  type Attachment,
  type TaskRecap,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  BLACK_BOX_SKILL_NAME,
  RETEST_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { BlackBoxServices } from "../src/blackbox/services.js";
import { database } from "../src/database/models.js";
import { RetestCommands } from "../src/retests/commands.js";
import { BUNDLE_FILE_NAME, RETEST_COMMAND } from "../src/retests/constants.js";
import { RetestServices } from "../src/retests/services.js";
import { bundleHash, retestReport } from "../src/retests/utils.js";
import {
  ACCOUNT_FILE,
  POLICY_FILE,
  PROJECT_DIR,
} from "../src/sandbox/constants.js";
import { ScopeCommands } from "../src/scope/commands.js";
import {
  artifactText,
  BUNDLE,
  createMockModels,
  enforcementOutput,
  fakeTask,
  PINNED_ADDRESS,
  RETEST,
  stubAssessment,
  type MockModels,
} from "./fakes.js";

const SITE_URL = "https://shop.example.com";

const INSTRUCTIONS = "Look for XSS in the coupon field";

const LOGIN = { username: "tester@example.com", password: "correct-horse" };

const SECOND_LOGIN = { username: "viewer@example.com", password: "staple-gun" };

const NO_LOGIN = { requiresLogin: false, reason: "Only public pages." };

const ARTIFACT_NAMES = ["retest-report.md", "retest.json", "traffic.jsonl"];

let network: MemoryRelay;
let alice: Agent;
let mallory: Agent;
let security: Agent;
let models: MockModels;
let enclosure: ReturnType<typeof stubAssessment>;

const bundleOf = (artifacts: Artifact[]) => {
  const bundle = artifacts.find(({ name }) => name === BUNDLE_FILE_NAME);

  if (bundle?.type !== "file") {
    throw new Error("Expected the test to deliver its bundle as a file");
  }

  return bundle;
};

const runOriginalTest = async (login?: typeof LOGIN) => {
  const task = await alice.propose(AGENT_NAME, "Test my shop", {
    skill: BLACK_BOX_SKILL_NAME,
    input: { url: SITE_URL, instructions: INSTRUCTIONS, login },
  });

  return bundleOf(await task.result());
};

const fileNamed = (name: string, text: string) =>
  ({
    id: "file-1",
    type: "file",
    name,
    stream: () => new Blob([text]).stream(),
  }) as Attachment;

useMemoryMongo(database);

describe("Retest", () => {
  beforeEach(async () => {
    models = createMockModels(() => NO_LOGIN);
    network = new MemoryRelay({ humans: { alice: "alice@example.com" } });
    enclosure = stubAssessment();

    const handle = await create({
      name: AGENT_NAME,
      network,
      ...AgentServices.profile(),
    });

    security = await handle.connect(AgentServices.connection(models.modelFor));
    alice = await (await create({ name: "alice", network })).connect();
    mallory = await (await create({ name: "mallory", network })).connect();
  });

  afterEach(async () => {
    await mallory.close();
    await alice.close();
    await security.close();
  });

  it("keeps a finished test's findings, scope and map as a bundle, and records who it was run for", async () => {
    const bundle = await runOriginalTest();
    const text = await new Response(bundle.stream()).text();

    expect(JSON.parse(text)).toEqual({
      ...BUNDLE,
      test: { requester: "alice", taskId: expect.any(String) },
    });

    expect(await RetestCommands.find(bundleHash(text))).toMatchObject({
      requester: "alice",
      principal: "alice@example.com",
      origin: SITE_URL,
      accounts: 0,
    });
  });

  it("runs the bundle's scripts again in a sandbox held to the original test's website, with no model", async () => {
    const bundle = await runOriginalTest();
    const text = await new Response(bundle.stream()).text();
    const calls = models.model.doGenerateCalls.length;

    vi.mocked(Workbench.prototype.open).mockClear();
    enclosure.commands.length = 0;
    enclosure.rootFiles.clear();

    const task = await alice.propose(AGENT_NAME, "Retest my shop", {
      skill: RETEST_SKILL_NAME,
      input: {},
      attachments: [bundle],
    });

    const artifacts = await task.result();

    expect(artifacts.map(({ name }) => name)).toEqual(ARTIFACT_NAMES);

    expect(artifactText(artifacts, "retest-report.md")).toContain(
      "0 of 1 findings still reproduce.",
    );

    expect(JSON.parse(artifactText(artifacts, "retest.json"))).toEqual(RETEST);

    expect(Workbench.prototype.open).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ allowOut: [PINNED_ADDRESS] }),
    );

    expect(JSON.parse(enclosure.rootFiles.get(POLICY_FILE)!)).toMatchObject({
      origin: SITE_URL,
      host: "shop.example.com",
      address: PINNED_ADDRESS,
      methods: expect.not.arrayContaining(["DELETE"]),
    });

    expect(enclosure.rootCommands.at(-1)).toContain("lockdown.py");

    expect(enclosure.files.get(`${PROJECT_DIR}/${BUNDLE_FILE_NAME}`)).toBe(
      text,
    );

    expect(
      enclosure.commands.filter((command) => command.startsWith("sec ")),
    ).toEqual([RETEST_COMMAND]);

    expect(models.model.doGenerateCalls).toHaveLength(calls);
  });

  it("retests when no model's provider has an API key, since it calls no model", async () => {
    const bundle = await runOriginalTest();

    vi.stubEnv("OPENAI_API_KEY", "");

    const task = await alice.propose(AGENT_NAME, "Retest my shop", {
      skill: RETEST_SKILL_NAME,
      input: {},
      attachments: [bundle],
    });

    expect((await task.result()).map(({ name }) => name)).toContain(
      "retest-report.md",
    );

    await expect(
      alice.propose(AGENT_NAME, "Test my shop", {
        skill: BLACK_BOX_SKILL_NAME,
        input: { url: SITE_URL, instructions: INSTRUCTIONS },
      }),
    ).rejects.toThrow(
      "gpt-6.1-sol isn't available right now. Choose another model",
    );
  });

  it("rejects a retest asked for by anyone but whoever the original test was run for", async () => {
    const bundle = await runOriginalTest();

    vi.mocked(Workbench.prototype.open).mockClear();

    const proposal = mallory.propose(AGENT_NAME, "Retest that shop", {
      skill: RETEST_SKILL_NAME,
      input: {},
      attachments: [bundle],
    });

    await expect(proposal).rejects.toThrow(TaskRejectedError);

    await expect(proposal).rejects.toThrow(
      /Only whoever the original test was run for can have it retested/,
    );

    expect(Workbench.prototype.open).not.toHaveBeenCalled();
  });

  it("rejects a bundle that was changed, or that this agent never delivered", async () => {
    const bundle = await runOriginalTest();
    const text = await new Response(bundle.stream()).text();

    vi.mocked(Workbench.prototype.open).mockClear();

    const changed = JSON.stringify({
      ...JSON.parse(text),
      origin: "https://bank.example.com",
    });

    for (const forged of [
      changed,
      text.replace("sys.exit(0)", "sys.exit(1)"),
    ]) {
      const proposal = alice.propose(AGENT_NAME, "Retest my shop", {
        skill: RETEST_SKILL_NAME,
        input: {},
        attachments: [
          attachment(forged, {
            name: BUNDLE_FILE_NAME,
            mimeType: "application/json",
          }),
        ],
      });

      await expect(proposal).rejects.toThrow(
        /isn't one this agent delivered, or it was changed since/,
      );
    }

    expect(Workbench.prototype.open).not.toHaveBeenCalled();
  });

  it("rejects a retest that names no test, and one proposed as a schedule", async () => {
    const bundle = await runOriginalTest();

    await expect(
      alice.propose(AGENT_NAME, "Retest my shop", {
        skill: RETEST_SKILL_NAME,
        input: {},
      }),
    ).rejects.toThrow(
      /needs attachments the proposal doesn't include: "bundle" \(The retest-bundle\.json the original test delivered/,
    );

    await expect(
      alice.propose(AGENT_NAME, "Retest my shop", {
        skill: RETEST_SKILL_NAME,
        input: {},
        attachments: [
          attachment("{}", {
            name: "findings.json",
            mimeType: "application/json",
          }),
        ],
      }),
    ).rejects.toThrow(
      /A retest needs the retest-bundle\.json the original test delivered/,
    );

    await expect(
      alice.schedule(AGENT_NAME, "Retest my shop weekly", {
        skill: RETEST_SKILL_NAME,
        input: {},
        attachments: [bundle],
        cron: { expression: "0 9 * * 1" },
      }),
    ).rejects.toThrow(/runs only as a one-off task/);
  });

  it("asks for the test account again when the original test signed in, and never keeps it", async () => {
    const bundle = await runOriginalTest(LOGIN);
    const text = await new Response(bundle.stream()).text();

    expect(text).not.toContain(LOGIN.password);

    expect(await RetestCommands.find(bundleHash(text))).toMatchObject({
      accounts: 1,
    });

    await expect(
      alice.propose(AGENT_NAME, "Retest my shop", {
        skill: RETEST_SKILL_NAME,
        input: {},
        attachments: [bundle],
      }),
    ).rejects.toThrow(
      /its scripts need one again\. Propose the retest with input\.login/,
    );

    enclosure.files.delete(ACCOUNT_FILE);

    const task = await alice.propose(AGENT_NAME, "Retest my shop", {
      skill: RETEST_SKILL_NAME,
      input: { login: LOGIN },
      attachments: [bundle],
    });

    await task.result();

    expect(JSON.parse(String(enclosure.files.get(ACCOUNT_FILE)))).toMatchObject(
      {
        accounts: { first: LOGIN },
      },
    );
  });

  it("asks for both test accounts again when the original test compared two", async () => {
    const task = await alice.propose(AGENT_NAME, "Test my shop", {
      skill: BLACK_BOX_SKILL_NAME,
      input: {
        url: SITE_URL,
        instructions: INSTRUCTIONS,
        login: LOGIN,
        secondLogin: SECOND_LOGIN,
      },
    });

    const bundle = bundleOf(await task.result());
    const text = await new Response(bundle.stream()).text();

    expect(await RetestCommands.find(bundleHash(text))).toMatchObject({
      accounts: 2,
    });

    for (const input of [{}, { login: LOGIN }]) {
      await expect(
        alice.propose(AGENT_NAME, "Retest my shop", {
          skill: RETEST_SKILL_NAME,
          input,
          attachments: [bundle],
        }),
      ).rejects.toThrow(
        /compared two test accounts.*input\.login and input\.secondLogin/,
      );
    }

    await expect(
      alice.propose(AGENT_NAME, "Retest my shop", {
        skill: RETEST_SKILL_NAME,
        input: { secondLogin: SECOND_LOGIN },
        attachments: [bundle],
      }),
    ).rejects.toThrow(/input\.secondLogin is a second test account/);

    const retested = await alice.propose(AGENT_NAME, "Retest my shop", {
      skill: RETEST_SKILL_NAME,
      input: { login: LOGIN, secondLogin: SECOND_LOGIN },
      attachments: [bundle],
    });

    await retested.result();

    expect(JSON.parse(String(enclosure.files.get(ACCOUNT_FILE)))).toMatchObject(
      {
        accounts: { first: LOGIN, second: SECOND_LOGIN },
      },
    );
  });

  it("rejects a login page that is off the original test's website", async () => {
    const bundle = await runOriginalTest();

    await expect(
      alice.propose(AGENT_NAME, "Retest my shop", {
        skill: RETEST_SKILL_NAME,
        input: {
          login: { ...LOGIN, loginUrl: "https://accounts.example.com/login" },
        },
        attachments: [bundle],
      }),
    ).rejects.toThrow(
      /input\.login\.loginUrl isn't on https:\/\/shop\.example\.com/,
    );
  });
});

const keptBundle = async () => {
  const { task, delivered } = fakeTask();

  stubAssessment();

  await BlackBoxServices.runBlackBoxTest(
    createMockModels(() => NO_LOGIN).model,
    task,
    {
      url: SITE_URL,
      instructions: INSTRUCTIONS,
      login: undefined,
    },
  );

  return delivered.find(({ name }) => name === BUNDLE_FILE_NAME)!.text;
};

const askToRetest = (principal: string, text: string) =>
  RetestServices.authorize({
    principal,
    attachments: [fileNamed(BUNDLE_FILE_NAME, text)],
  });

describe("a retest run without a relay", () => {
  it("reads the bundle from the test it follows up on", async () => {
    const text = await keptBundle();

    const previous = {
      id: "task-1",
      artifacts: [
        { id: "a-1", type: "text", name: "security-report.md", text: "..." },
        fileNamed(BUNDLE_FILE_NAME, text),
      ],
    } as unknown as TaskRecap;

    const { test, bundle } = await RetestServices.authorize({
      principal: "owner@example.com",
      previous,
      attachments: [],
    });

    expect(bundle).toEqual({
      ...BUNDLE,
      test: { requester: "alice", taskId: "task-1" },
    });

    expect(test).toMatchObject({ taskId: "task-1", origin: SITE_URL });
  });

  it("asks for the bundle to be attached when the earlier test's recap left it out", async () => {
    const previous = {
      id: "task-1",
      artifacts: [],
      omitted: [{ kind: "artifact", name: BUNDLE_FILE_NAME, count: 1 }],
    } as unknown as TaskRecap;

    await expect(
      RetestServices.authorize({
        principal: "owner@example.com",
        previous,
        attachments: [],
      }),
    ).rejects.toThrow(
      /The earlier test's retest-bundle\.json didn't carry over to this follow-up, so attach it/,
    );
  });

  it("refuses the same follow-up from another principal of the same requesting agent", async () => {
    const text = await keptBundle();

    await expect(
      RetestServices.authorize({
        principal: "someone-else@example.com",
        attachments: [fileNamed(BUNDLE_FILE_NAME, text)],
      }),
    ).rejects.toThrow(/Only whoever the original test was run for/);
  });

  it("keeps two tests that found the same things apart, each retested only by its own principal", async () => {
    const mine = await keptBundle();
    const { task, delivered } = fakeTask();

    Object.assign(task, { id: "task-2", principal: "other@example.com" });
    stubAssessment();

    await BlackBoxServices.runBlackBoxTest(
      createMockModels(() => NO_LOGIN).model,
      task,
      {
        url: SITE_URL,
        instructions: INSTRUCTIONS,
        login: undefined,
      },
    );

    const theirs = delivered.find(
      ({ name }) => name === BUNDLE_FILE_NAME,
    )!.text;

    expect(theirs).not.toBe(mine);

    await expect(
      askToRetest("other@example.com", theirs),
    ).resolves.toMatchObject({
      test: { taskId: "task-2" },
    });

    await expect(askToRetest("owner@example.com", mine)).resolves.toMatchObject(
      {
        test: { taskId: "task-1" },
      },
    );

    await expect(askToRetest("owner@example.com", theirs)).rejects.toThrow(
      /Only whoever the original test was run for/,
    );
  });

  it("refuses a file that is too large to be a bundle without reading it all", async () => {
    await expect(
      RetestServices.authorize({
        principal: "owner@example.com",
        attachments: [fileNamed(BUNDLE_FILE_NAME, "x".repeat(6 * 1024 * 1024))],
      }),
    ).rejects.toThrow(/isn't one this agent delivered/);
  });

  it("checks who asks again when the task runs, and opens no sandbox for anyone else", async () => {
    const text = await keptBundle();
    const { task } = fakeTask("Retest my shop");

    vi.mocked(Workbench.prototype.open).mockClear();

    Object.assign(task, {
      principal: "someone-else@example.com",
      attachments: [fileNamed(BUNDLE_FILE_NAME, text)],
    });

    await expect(RetestServices.retest(task, [])).rejects.toThrow(
      /Only whoever the original test was run for/,
    );

    expect(Workbench.prototype.open).not.toHaveBeenCalled();
  });

  it("tests nothing when the website no longer resolves to a public address", async () => {
    const text = await keptBundle();
    const { task } = fakeTask("Retest my shop");

    vi.mocked(Workbench.prototype.open).mockClear();
    vi.spyOn(ScopeCommands, "resolve").mockResolvedValue(["10.0.0.5"]);
    Object.assign(task, { attachments: [fileNamed(BUNDLE_FILE_NAME, text)] });

    await expect(RetestServices.retest(task, [])).rejects.toThrow(
      /resolves to 10\.0\.0\.5, which isn't on the public internet/,
    );

    expect(Workbench.prototype.open).not.toHaveBeenCalled();
  });

  it("runs nothing when the sandbox can't be held to the website", async () => {
    const text = await keptBundle();
    const enclosed = stubAssessment();
    const { task, delivered } = fakeTask("Retest my shop");

    enclosed.lockdown.output = enforcementOutput(["privileges", "files"]);
    Object.assign(task, { attachments: [fileNamed(BUNDLE_FILE_NAME, text)] });

    await expect(RetestServices.retest(task, [])).rejects.toThrow(
      /couldn't be held to its scope, so nothing was tested/,
    );

    expect(enclosed.commands).not.toContain(RETEST_COMMAND);
    expect(delivered).toEqual([]);
  });

  it("delivers the audit trail and takes the password out of what it delivers", async () => {
    const text = await keptBundle();
    const [result] = RETEST.results;

    stubAssessment({
      retest: {
        ...RETEST,
        results: [{ ...result!, output: `Signed in with ${LOGIN.password}` }],
      },
      files: {
        "traffic.jsonl": `{"url":"https://shop.example.com/login?p=${LOGIN.password}"}\n`,
      },
    });

    const { task, delivered } = fakeTask("Retest my shop");

    Object.assign(task, { attachments: [fileNamed(BUNDLE_FILE_NAME, text)] });

    const outcome = await RetestServices.retest(task, [LOGIN]);

    expect(outcome.results[0]?.output).toBe("Signed in with [redacted]");
    expect(delivered.map(({ name }) => name)).toEqual(ARTIFACT_NAMES);

    delivered.forEach(({ name, text: content }) => {
      expect(content, name).not.toContain(LOGIN.password);
      expect(content, name).toContain("[redacted]");
    });
  });

  it("writes a report that tells a fix from a script that still demonstrates its finding", () => {
    const [result] = RETEST.results;

    const report = retestReport(
      {
        ...RETEST,
        results: [
          result!,
          {
            ...result!,
            id: "F-002",
            title: "Sessions outlive sign-out",
            reproduced: true,
            exitCode: 0,
            output: "",
          },
        ],
      },
      "task-1",
    );

    expect(report).toContain("# Retest of https://shop.example.com");
    expect(report).toContain("1 of 2 findings still reproduce.");

    expect(report.indexOf("### F-002: Sessions outlive sign-out")).toBeLessThan(
      report.indexOf("## No Longer Reproduces"),
    );

    expect(report.indexOf("### F-001:")).toBeGreaterThan(
      report.indexOf("## No Longer Reproduces"),
    );

    expect(report).toContain("The coupon code is escaped now.");
    expect(report).toContain("(none)");
  });
});
