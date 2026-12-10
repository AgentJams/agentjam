import { Workbench } from "@agentjam/lib-harness";
import { stubSandbox, useMemoryMongo } from "@agentjam/lib-testing";
import { attachment, TaskRejectedError } from "@agentjam/sdk";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  AGENT_ADDRESS,
  WRITE_POSTMORTEM_SKILL_NAME,
} from "../src/agent/constants.js";
import { CasefileCommands } from "../src/casefiles/commands.js";
import { CasefileModel } from "../src/casefiles/models.js";
import { database } from "../src/database/models.js";
import { IncidentModel } from "../src/incidents/models.js";
import { LogServices } from "../src/logs/services.js";
import { WORKSPACE_LAYOUT } from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import { TraceCommands } from "../src/traces/commands.js";
import {
  artifactText,
  EVIDENCE_QUERY_OUTPUT,
  EVIDENCE_SUMMARY,
  EVIDENCE_ZIP,
  isBlindReview,
  promptText,
  reviewStep,
  scriptedModel,
  stubEvidenceSandbox,
  SUPPORTED_HYPOTHESIS,
  textStep,
  toolCallStep,
  type ModelCall,
  type ModelStep,
} from "./fakes.js";
import { connectFactoryNetwork, type FactoryNetwork } from "./network.js";

const { stubOAuth } = vi.hoisted(() => ({
  stubOAuth: (provider: string) => ({
    provider,
    scopes: ["test"],
    authorize: async () => undefined,
    token: async () => `${provider}-test-token`,
    release: async () => {},
    watch: () => () => {},
  }),
}));

vi.mock("../src/connections/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  githubOAuth: stubOAuth("github"),
  atlassianOAuth: stubOAuth("atlassian"),
  sentryOAuth: stubOAuth("sentry"),
  pagerDutyOAuth: stubOAuth("pagerduty"),
}));

const REPOSITORY = "acme/shop";

const PRINCIPAL = "guest:alice";

const PULL_REQUEST_URL = "https://github.com/acme/shop/pull/8";

const PROJECT = WORKSPACE_LAYOUT.project;

const STARTER_PATH = fileURLToPath(
  new URL(
    "../skills/postmortem-writing/starters/postmortem.md",
    import.meta.url,
  ),
);

const POSTMORTEM = `# Postmortem: checkout failed after checkout@4.2.1

| | |
| --- | --- |
| Date of the incident | 2026-11-18 |
| Duration | 05:21 to 06:02 UTC |
| Status | Draft |
| Fix | ${PULL_REQUEST_URL} |

## Summary

Checkout returned errors for 41 minutes after checkout@4.2.1 was deployed.

## Impact

- Who was affected: customers applying a coupon at checkout
- Not known: how many, since the logs hold no customer id

## Timeline

All times UTC.

| Time | Event | Source |
| --- | --- | --- |
| 05:18 | checkout@4.2.1 deployed | evidence/deploys.json |
| 05:21 | First error | obs correlate |

## Root cause

The release read a coupon's total before it was set.

### Contributing factors

- No test covered an empty cart

## Detection and response

- First error to first alert: not known, since no alert was pulled

## What was ruled out

- Nothing was refuted

## Action items

| Action | Kind | Owner | Done when |
| --- | --- | --- | --- |
| Test the empty cart | Prevent | needs assigning | The test fails without the fix |

## Not known

- How many customers were affected
`;

const WRITE_POSTMORTEM = [
  toolCallStep("readSkill", { name: "postmortem-writing", file: null }),
  toolCallStep("write", { path: "postmortem.md", content: POSTMORTEM }),
  toolCallStep("finish", {}),
  textStep("The postmortem is handed in."),
];

const REVISION = "Say in the summary that only coupon orders failed";

const REVISED = POSTMORTEM.replace(
  "Checkout returned errors",
  "Checkout returned errors on coupon orders",
);

const WROTE_POSTMORTEM = WRITE_POSTMORTEM.slice(0, -1);

const LONG_POSTMORTEM =
  `${POSTMORTEM.trimEnd()}\n\n## Appendix\n\n` +
  "Each failed request was replayed. ".repeat(700);

const WROTE_LONG_POSTMORTEM = [
  toolCallStep("readSkill", { name: "postmortem-writing", file: null }),
  toolCallStep("write", { path: "postmortem.md", content: LONG_POSTMORTEM }),
  toolCallStep("finish", {}),
];

const REVISE_POSTMORTEM = [
  toolCallStep("write", { path: "postmortem.md", content: REVISED }),
  toolCallStep("finish", {}),
];

interface FollowUp {
  text?: string;
  follows?: string;
  files?: Record<string, string>;
}

let network: FactoryNetwork;

const seedIncident = (fields: Record<string, unknown> = {}) =>
  IncidentModel.create({
    principal: PRINCIPAL,
    repository: REPOSITORY,
    source: "error",
    sourceKeys: ["sentry:acme/shop:4501"],
    title: "TypeError in applyCoupon",
    status: "fixed",
    rootCause: "applyCoupon reads total before the cart is priced.",
    confidence: "high",
    pullRequestUrl: PULL_REQUEST_URL,
    ...fields,
  });

const seedCasefile = async (archive: Uint8Array | undefined = EVIDENCE_ZIP) => {
  const incident = await seedIncident();

  await CasefileCommands.save(incident._id, PRINCIPAL, {
    summary: EVIDENCE_SUMMARY,
    rootCause: {
      statement: SUPPORTED_HYPOTHESIS.statement,
      query: SUPPORTED_HYPOTHESIS.query!,
      output: EVIDENCE_QUERY_OUTPUT,
    },
    hypotheses: [{ ...SUPPORTED_HYPOTHESIS, output: EVIDENCE_QUERY_OUTPUT }],
    forced: false,
    reviewed: true,
    archive,
  });

  return incident;
};

const proposePostmortem = (
  input: Record<string, unknown> = {},
  { text = "Write the postmortem", follows, files = {} }: FollowUp = {},
) =>
  network.requester.propose(AGENT_ADDRESS, text, {
    skill: WRITE_POSTMORTEM_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
    follows,
    attachments: Object.entries(files).map(([name, content]) =>
      attachment(content, { name }),
    ),
  });

const writePostmortem = async (input: Record<string, unknown> = {}) =>
  (await proposePostmortem(input)).result();

const tracedPostmortem = async (input: Record<string, unknown>) => {
  const task = await proposePostmortem(input);

  await task.result();

  await vi.waitFor(async () => {
    expect((await TraceCommands.trace(task.id))?.endedAt).toBeDefined();
  });

  return task;
};

const seededPostmortems = (
  written: MockInstance<typeof SandboxServices.writeFile>,
) =>
  written.mock.calls
    .filter(([, path]) => path === "postmortem.md")
    .map(([, , content]) => content);

const writerCalls = (calls: ModelCall[]) =>
  calls.filter((call) => promptText(call).includes("You write postmortems"));

describe("Write Postmortem", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
  });

  it("writes the postmortem in the sandbox from the stored investigation's evidence, without investigating again", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubSandbox();
    const model = scriptedModel(WRITE_POSTMORTEM);
    const incident = await seedCasefile();

    network = await connectFactoryNetwork(model);

    const artifacts = await writePostmortem({
      incident: incident._id.toString(),
    });

    expect(artifactText(artifacts, "postmortem.md")).toBe(POSTMORTEM);

    expect(sandbox.files.get(`${PROJECT}/evidence.zip`)).toEqual(EVIDENCE_ZIP);

    expect(sandbox.commands).toContain(
      "python -m zipfile -e evidence.zip evidence/",
    );

    expect(sandbox.files.get(`${PROJECT}/incident.md`)).toContain(
      "applyCoupon reads total before the cart is priced.",
    );

    expect(model.doGenerateCalls).toHaveLength(3);
    expect(promptText(model.doGenerateCalls[0]!)).toContain(PULL_REQUEST_URL);
  });

  it("delivers the files the writer put in its outputs before the postmortem", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubSandbox();
    const model = scriptedModel(WRITE_POSTMORTEM);
    const incident = await seedCasefile();
    const { outputs } = WORKSPACE_LAYOUT;

    sandbox.files.set(`${outputs}/timeline.csv`, "at,event\n");
    network = await connectFactoryNetwork(model);

    const artifacts = await writePostmortem({
      incident: incident._id.toString(),
    });

    expect(artifacts.map(({ name }) => name)).toEqual([
      "timeline.csv",
      "postmortem.md",
    ]);

    expect(promptText(model.doGenerateCalls[0]!)).toContain(
      `Anything you write to ${outputs}/ is delivered`,
    );
  });

  it("starts from the skill's starter document and refuses a finish that leaves a part of it unfilled", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const written = vi.spyOn(SandboxServices, "writeFile");

    stubSandbox();

    const unfilled = POSTMORTEM.replace(
      "| Test the empty cart | Prevent | needs assigning | The test fails without the fix |",
      '| <A specific change> | Prevent | <owner, or "needs assigning"> | <how to tell> |',
    );

    const untimed = POSTMORTEM.replace("| 05:18 |", "| Before the errors |")
      .replace("| 05:21 |", "| Later |")
      .replace("## Not known\n\n- How many customers were affected\n", "");

    const model = scriptedModel([
      toolCallStep("finish", {}),
      toolCallStep("write", { path: "postmortem.md", content: unfilled }),
      toolCallStep("finish", {}),
      toolCallStep("write", { path: "postmortem.md", content: untimed }),
      toolCallStep("finish", {}),
      toolCallStep("write", { path: "postmortem.md", content: POSTMORTEM }),
      toolCallStep("finish", {}),
      textStep("The postmortem is handed in."),
    ]);

    await seedCasefile();

    network = await connectFactoryNetwork(model);

    const artifacts = await writePostmortem();

    const refusals = [1, 3, 5].map((call) =>
      promptText(model.doGenerateCalls[call]!),
    );

    expect(written).toHaveBeenCalledWith(
      expect.anything(),
      "postmortem.md",
      await readFile(STARTER_PATH, "utf8"),
    );

    expect(refusals[0]).toContain("postmortem.md is still the starter");
    expect(refusals[1]).toContain("still has 3 of the starter's placeholders");
    expect(refusals[1]).toContain("<A specific change>");
    expect(refusals[2]).toContain('has no \\"## Not known\\" section');
    expect(artifactText(artifacts, "postmortem.md")).toBe(POSTMORTEM);
  });

  it("hands a postmortem in with what its checks still find once the finish was refused as often as it may be", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");
    stubSandbox();

    const untimed = POSTMORTEM.replace(
      "| 05:18 |",
      "| Before the errors |",
    ).replace("| 05:21 |", "| Later |");

    const model = scriptedModel([
      toolCallStep("write", { path: "postmortem.md", content: untimed }),
      toolCallStep("finish", {}),
      toolCallStep("finish", {}),
      toolCallStep("finish", {}),
      toolCallStep("finish", {}),
      textStep("The postmortem is handed in."),
    ]);

    await seedCasefile();

    network = await connectFactoryNetwork(model);

    const postmortem = artifactText(await writePostmortem(), "postmortem.md");

    expect(postmortem).toContain("## Draft notes");
    expect(postmortem).toContain("The Timeline table has no row with a time.");
  });

  it("fails rather than delivering the starter when the model never wrote the postmortem", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");
    stubSandbox();

    await seedCasefile();

    network = await connectFactoryNetwork(
      scriptedModel([textStep("Done."), textStep("Done."), textStep("Done.")]),
    );

    await expect(writePostmortem()).rejects.toThrow(
      "The postmortem wasn't written before its time was up",
    );
  });

  it("investigates the chosen logs first when no investigation is stored, and keeps it for the next time", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubEvidenceSandbox();
    const incident = await seedIncident();

    const search = vi.fn(async () => [
      {
        timestamp: new Date("2026-11-18T05:21:04.000Z"),
        level: "error",
        message: "TypeError: Cannot read properties of undefined",
        attributes: {},
      },
    ]);

    vi.spyOn(LogServices, "delegatedAdapters").mockReturnValue({
      splunk: { search },
    });

    const steps: ModelStep[] = [
      toolCallStep("searchLogs", {
        provider: "splunk",
        name: "errors",
        query: "TypeError",
      }),
      toolCallStep("write", {
        path: "evidence/hypotheses.json",
        content: JSON.stringify({ hypotheses: [SUPPORTED_HYPOTHESIS] }),
      }),
      toolCallStep("finish", {
        summary: EVIDENCE_SUMMARY,
        rootCause: SUPPORTED_HYPOTHESIS.id,
      }),
      textStep("The investigation is handed in."),
      ...WRITE_POSTMORTEM,
    ];

    let taken = 0;

    const model = scriptedModel([]);

    model.doGenerate = async (call) => {
      model.doGenerateCalls.push(call);

      return isBlindReview(call)
        ? reviewStep({ [SUPPORTED_HYPOTHESIS.id]: undefined })
        : steps[taken++]!;
    };

    network = await connectFactoryNetwork(model, { splunk: {} });

    const artifacts = await writePostmortem({
      logs: { provider: "splunk" },
    });

    expect(artifactText(artifacts, "postmortem.md")).toBe(POSTMORTEM);
    expect(search).toHaveBeenCalledOnce();

    expect(promptText(writerCalls(model.doGenerateCalls)[0]!)).toContain(
      "is what the investigation pulled and found",
    );

    expect(sandbox.files.get(`${PROJECT}/evidence.zip`)).toEqual(EVIDENCE_ZIP);

    await expect(
      CasefileModel.findOne({ incident: incident._id }).lean(),
    ).resolves.toMatchObject({
      principal: PRINCIPAL,
      summary: EVIDENCE_SUMMARY,
      reviewed: true,
      rootCause: { statement: SUPPORTED_HYPOTHESIS.statement },
    });
  });

  it("writes from the incident's record alone, saying so, when it was never investigated and no logs are chosen", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubSandbox();
    const model = scriptedModel(WRITE_POSTMORTEM);

    await seedIncident();

    network = await connectFactoryNetwork(model);

    await writePostmortem();

    expect(promptText(model.doGenerateCalls[0]!)).toContain(
      "production's evidence of this incident was never pulled",
    );

    expect(sandbox.files.has(`${PROJECT}/evidence.zip`)).toBe(false);
  });

  it("revises the earlier postmortem of the same incident in a follow-up, going on from its writer's conversation", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const written = vi.spyOn(SandboxServices, "writeFile");
    const starter = await readFile(STARTER_PATH, "utf8");

    stubSandbox();

    const model = scriptedModel([...WROTE_POSTMORTEM, ...REVISE_POSTMORTEM]);
    const incident = await seedCasefile();
    const input = { incident: incident._id.toString() };

    network = await connectFactoryNetwork(model);

    const first = await tracedPostmortem(input);

    const followUp = await proposePostmortem(input, {
      text: REVISION,
      follows: first.id,
    });

    const artifacts = await followUp.result();
    const opening = promptText(model.doGenerateCalls[WROTE_POSTMORTEM.length]!);

    expect(artifactText(artifacts, "postmortem.md")).toBe(REVISED);
    expect(seededPostmortems(written)).toEqual([starter, POSTMORTEM]);
    expect(opening).toContain("Checkout returned errors for 41 minutes");
    expect(opening).toContain(REVISION);
    expect(opening).toContain("Revise it rather than starting over");
    expect(opening).toContain("The files it wrote are still in your workspace");

    expect(Workbench.prototype.adopt).toHaveBeenCalledWith(
      expect.any(String),
      first.id,
      followUp.id,
      expect.objectContaining({
        tags: { kind: "postmortem", incident: input.incident },
      }),
    );
  });

  it("copies the requester's files beside the postmortem and lists them in the writer's opening", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubSandbox();
    const model = scriptedModel(WRITE_POSTMORTEM);
    const incident = await seedCasefile();

    network = await connectFactoryNetwork(model);

    await (
      await proposePostmortem(
        { incident: incident._id.toString() },
        { files: { "timeline.txt": "05:21 paged the on-call engineer" } },
      )
    ).result();

    const opening = promptText(model.doGenerateCalls[0]!);

    expect(sandbox.files.has(`${WORKSPACE_LAYOUT.uploads}/timeline.txt`)).toBe(
      true,
    );

    expect(opening).toContain("## Attached files");
    expect(opening).toContain("../uploads/timeline.txt");
  });

  it("revises the whole earlier postmortem in a follow-up when the relay's recap holds only its start", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const written = vi.spyOn(SandboxServices, "writeFile");
    const starter = await readFile(STARTER_PATH, "utf8");

    stubSandbox();

    const model = scriptedModel([
      ...WROTE_LONG_POSTMORTEM,
      ...REVISE_POSTMORTEM,
    ]);

    const input = { incident: (await seedCasefile())._id.toString() };

    network = await connectFactoryNetwork(model);

    const first = await tracedPostmortem(input);

    await (
      await proposePostmortem(input, { text: REVISION, follows: first.id })
    ).result();

    expect(seededPostmortems(written)).toEqual([starter, LONG_POSTMORTEM]);
  });

  it("writes a follow-up of another incident's postmortem afresh", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const written = vi.spyOn(SandboxServices, "writeFile");
    const starter = await readFile(STARTER_PATH, "utf8");

    stubSandbox();

    const model = scriptedModel([...WROTE_POSTMORTEM, ...WROTE_POSTMORTEM]);
    const incident = await seedCasefile();
    const other = await seedIncident({ sourceKeys: ["sentry:acme/shop:4502"] });

    network = await connectFactoryNetwork(model);

    const first = await tracedPostmortem({ incident: incident._id.toString() });

    await (
      await proposePostmortem(
        { incident: other._id.toString() },
        { text: REVISION, follows: first.id },
      )
    ).result();

    const opening = promptText(model.doGenerateCalls[WROTE_POSTMORTEM.length]!);

    expect(seededPostmortems(written)).toEqual([starter, starter]);
    expect(opening).not.toContain("Checkout returned errors for 41 minutes");
    expect(opening).not.toContain(REVISION);

    expect(Workbench.prototype.adopt).toHaveBeenLastCalledWith(
      expect.any(String),
      first.id,
      expect.any(String),
      expect.objectContaining({
        tags: { kind: "postmortem", incident: other._id.toString() },
      }),
    );
  });

  it("writes on the model its input chose", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");
    stubSandbox();

    const model = scriptedModel(WRITE_POSTMORTEM);

    await seedCasefile();

    network = await connectFactoryNetwork(model);

    await writePostmortem({ model: "gpt-6.2-sol" });

    expect(network.chosenModels).toEqual(["gpt-6.2-sol"]);
    expect(writerCalls(model.doGenerateCalls)).toHaveLength(3);
  });

  it("rejects a model whose provider has no API key", async () => {
    await seedCasefile();

    network = await connectFactoryNetwork();

    await expect(writePostmortem({ model: "claude-opus-5-5" })).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(network.chosenModels).toEqual([]);
  });

  it("only writes the postmortem of the requester's own incident", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");
    stubSandbox();

    const incident = await seedIncident({ principal: "guest:mallory" });

    network = await connectFactoryNetwork(scriptedModel(WRITE_POSTMORTEM));

    await expect(
      writePostmortem({ incident: incident._id.toString() }),
    ).rejects.toThrow(/no incident/i);
  });

  it("fails with a clear reason when the evidence sandbox isn't configured", async () => {
    vi.stubEnv("E2B_API_KEY", "");

    await seedCasefile();

    network = await connectFactoryNetwork();

    await expect(writePostmortem()).rejects.toThrow(
      "which this factory agent isn't configured with",
    );
  });

  it("rejects a schedule, since a postmortem is written once per incident", async () => {
    network = await connectFactoryNetwork();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Write postmortems", {
        skill: WRITE_POSTMORTEM_SKILL_NAME,
        cron: { expression: "0 9 * * 1" },
        input: { repository: REPOSITORY },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});
