import { DEFAULT_MODEL } from "@agentjam/lib-models";
import { useMemoryMongo } from "@agentjam/lib-testing";
import { TaskRejectedError } from "@agentjam/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  IMPROVE_OBSERVABILITY_SKILL_NAME,
} from "../src/agent/constants.js";
import { CasefileCommands } from "../src/casefiles/commands.js";
import {
  EXPLORE_REPOSITORY_SKILL_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
} from "../src/coder/constants.js";
import { database } from "../src/database/models.js";
import { IncidentModel } from "../src/incidents/models.js";
import type { Evidence } from "../src/investigation/types.js";
import {
  ANSWER_MARKDOWN,
  artifactText,
  EVIDENCE_QUERY_OUTPUT,
  EVIDENCE_ZIP,
  PULL_REQUEST_REPORT,
  sentEvidence,
  SUPPORTED_HYPOTHESIS,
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

const THIN: Evidence = {
  summary: "Checkout errors rose at 05:21, and the logs carry no request id.",
  rootCause: undefined,
  hypotheses: [
    {
      id: "h1",
      statement: "The errors follow the release checkout@4.2.1.",
      status: "untested",
      query: "obs correlate --onset 2026-11-18T05:21:00Z",
      rejection: "The output names no release.",
    },
    {
      id: "h2",
      statement: "The payment provider timed out.",
      status: "untested",
      query: null,
      result: "No log records a call to the provider.",
    },
  ],
  forced: false,
  reviewed: true,
  archive: EVIDENCE_ZIP,
};

const DECIDED: Evidence = {
  ...THIN,
  rootCause: {
    statement: SUPPORTED_HYPOTHESIS.statement,
    query: SUPPORTED_HYPOTHESIS.query!,
    output: EVIDENCE_QUERY_OUTPUT,
  },
  hypotheses: [SUPPORTED_HYPOTHESIS],
};

let network: FactoryNetwork;

const seedIncident = async (
  evidence: Evidence | undefined,
  fields: Record<string, unknown> = {},
) => {
  const incident = await IncidentModel.create({
    principal: PRINCIPAL,
    repository: REPOSITORY,
    source: "alert",
    sourceKeys: ["datadog:monitor:77"],
    title: "Checkout error rate is high",
    status: "unfixed",
    ...fields,
  });

  if (evidence !== undefined) {
    await CasefileCommands.save(incident._id, incident.principal, evidence);
  }

  return incident;
};

const improve = async (input: Record<string, unknown> = {}) => {
  const task = await network.requester.propose(AGENT_ADDRESS, "Improve", {
    skill: IMPROVE_OBSERVABILITY_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
  });

  return task.result();
};

const coderSkills = () =>
  network.coder.onTask.mock.calls.map(([task]) => task.skill);

describe("Improve Observability", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
  });

  it("has the coder explore where the failure runs first, then open a pull request adding only what the evidence lacked", async () => {
    const incident = await seedIncident(THIN);

    network = await connectFactoryNetwork();

    const artifacts = await improve({ baseBranch: "main" });

    expect(coderSkills()).toEqual([
      EXPLORE_REPOSITORY_SKILL_NAME,
      IMPLEMENT_CHANGE_SKILL_NAME,
    ]);

    const [exploration] = network.coder.explorations();
    const [pullRequest] = network.coder.pullRequests();

    expect(exploration?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      baseBranch: "main",
    });

    expect(exploration?.text).toContain("Checkout error rate is high");
    expect(exploration?.text).toContain("The payment provider timed out.");
    expect(exploration?.text).toContain("The output names no release.");
    await expect(sentEvidence(exploration!)).resolves.toEqual(EVIDENCE_ZIP);

    expect(pullRequest?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      baseBranch: "main",
      draft: false,
      monitorCi: true,
    });

    expect(pullRequest?.text).toContain(ANSWER_MARKDOWN);

    expect(pullRequest?.text).toContain(
      "Add only logging, a metric or an alert",
    );

    expect(pullRequest?.text).toContain("Change no behaviour");
    expect(pullRequest?.text).toContain("Never log a secret");
    await expect(sentEvidence(pullRequest!)).resolves.toEqual(EVIDENCE_ZIP);

    expect(network.coder.reviewMonitors()).toEqual([
      expect.objectContaining({
        skill: MONITOR_REVIEWS_SKILL_NAME,
        config: {
          repository: REPOSITORY,
          pullRequest: 8,
          model: DEFAULT_MODEL,
          monitorCi: true,
        },
      }),
    ]);

    const observability = artifactText(artifacts, "observability.md");

    expect(observability).toContain(
      "No hypothesis was supported by the evidence",
    );

    expect(observability).toContain(ANSWER_MARKDOWN);

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    await expect(
      IncidentModel.findById(incident._id).lean(),
    ).resolves.toMatchObject({
      status: "unfixed",
      observabilityPullRequestUrl: PULL_REQUEST_URL,
    });
  });

  it("opens one such pull request per incident", async () => {
    await seedIncident(THIN);

    network = await connectFactoryNetwork();

    await improve();

    const artifacts = await improve({ incident: PULL_REQUEST_URL });

    expect(coderSkills()).toHaveLength(2);

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      `No new pull request was opened, since ${PULL_REQUEST_URL} already adds what was missing.`,
    );
  });

  it("starts no coder task when the evidence supported a root cause", async () => {
    await seedIncident(DECIDED);

    network = await connectFactoryNetwork();

    const artifacts = await improve();

    expect(network.coder.onTask).not.toHaveBeenCalled();

    expect(artifactText(artifacts, "observability.md")).toContain(
      SUPPORTED_HYPOTHESIS.statement,
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      "No pull request was opened, since the evidence supported a root cause.",
    );
  });

  it("explores an incident production was never investigated for, saying so", async () => {
    vi.stubEnv("E2B_API_KEY", "");

    await seedIncident(undefined);

    network = await connectFactoryNetwork();

    await improve();

    const [exploration] = network.coder.explorations();

    expect(exploration?.text).toContain(
      "Production's logs and telemetry were never investigated for this incident",
    );

    await expect(sentEvidence(exploration!)).resolves.toBeUndefined();
  });

  it("records no pull request when the coder changed nothing", async () => {
    const incident = await seedIncident(THIN);

    network = await connectFactoryNetwork();

    network.coder.options.pullRequestReport =
      "Nothing is missing: the path already logs each step.";

    const artifacts = await improve();

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      "Nothing is missing: the path already logs each step.",
    );

    expect(network.coder.reviewMonitors()).toEqual([]);

    expect(
      (await IncidentModel.findById(incident._id).lean())
        ?.observabilityPullRequestUrl,
    ).toBeUndefined();
  });

  it("runs on the model its input chose, and has the coder agent explore, open the pull request and address its review feedback on it too", async () => {
    await seedIncident(THIN);

    network = await connectFactoryNetwork();

    await improve({ model: "gpt-6.2-sol" });

    expect(network.chosenModels).toEqual(["gpt-6.2-sol"]);

    expect(network.coder.explorations()[0]?.input).toMatchObject({
      model: "gpt-6.2-sol",
    });

    expect(network.coder.pullRequests()[0]?.input).toMatchObject({
      model: "gpt-6.2-sol",
    });

    expect(network.coder.reviewMonitors()[0]?.config).toMatchObject({
      model: "gpt-6.2-sol",
      monitorCi: true,
    });
  });

  it("rejects a model whose provider has no API key", async () => {
    await seedIncident(THIN);

    network = await connectFactoryNetwork();

    await expect(improve({ model: "claude-opus-5-5" })).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(network.chosenModels).toEqual([]);
    expect(network.coder.onTask).not.toHaveBeenCalled();
  });

  it("only improves the requester's own incident, and only as a task", async () => {
    const incident = await seedIncident(THIN, { principal: "guest:mallory" });

    network = await connectFactoryNetwork();

    await expect(
      improve({ incident: incident._id.toString() }),
    ).rejects.toThrow(/no incident/i);

    expect(network.coder.onTask).not.toHaveBeenCalled();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Improve", {
        skill: IMPROVE_OBSERVABILITY_SKILL_NAME,
        cron: { expression: "0 9 * * 1" },
        input: { repository: REPOSITORY },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});
