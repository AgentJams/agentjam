import { stubSandbox, useMemoryMongo } from "@agentjam/lib-testing";
import { TaskRejectedError, type Artifact } from "@agentjam/sdk";
import { Types } from "mongoose";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  RELIABILITY_DIGEST_SKILL_NAME,
} from "../src/agent/constants.js";
import { database } from "../src/database/models.js";
import {
  DIGEST_CHART_FILE,
  DIGEST_METRIC_FILE,
} from "../src/digests/constants.js";
import { DigestModel } from "../src/digests/models.js";
import { digestPeriod, groupIncidents } from "../src/digests/utils.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../src/github/constants.js";
import { Incident, IncidentModel } from "../src/incidents/models.js";
import type { IncidentRecord } from "../src/incidents/types.js";
import { WORKSPACE_LAYOUT } from "../src/sandbox/constants.js";
import { artifactText } from "./fakes.js";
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

const FINGERPRINT = "3f9a1c7e5b2d4f60a1b2c3d4e5f60718";

const DAY_MS = 24 * 60 * 60_000;

const OBS = fileURLToPath(new URL("../template/obs/obs.py", import.meta.url));

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

const hasMatplotlib =
  spawnSync("python3", ["-c", "import matplotlib"]).status === 0;

const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let network: FactoryNetwork;

let seeded = 0;

const seed = (fields: Record<string, unknown> = {}) =>
  IncidentModel.create({
    principal: PRINCIPAL,
    repository: REPOSITORY,
    source: "error",
    sourceKeys: [`sentry:acme/${++seeded}`],
    title: "TypeError in applyCoupon",
    status: "fixed",
    createdAt: daysAgo(2),
    ...fields,
  });

const seedRecurring = async () => {
  await seed({
    fingerprint: FINGERPRINT,
    status: "verified",
    createdAt: daysAgo(20),
    mergedAt: daysAgo(19),
    verifiedAt: daysAgo(16),
  });

  return seed({ fingerprint: FINGERPRINT, createdAt: daysAgo(2) });
};

const seedNoisyAlert = () =>
  seed({
    source: "alert",
    title: "High CPU on checkout",
    status: "dismissed",
    occurrences: 4,
    createdAt: daysAgo(3),
  });

const digestArtifacts = async (
  input: Record<string, unknown> = {},
): Promise<Artifact[]> => {
  network ??= await connectFactoryNetwork();

  const task = await network.requester.propose(AGENT_ADDRESS, "Digest", {
    skill: RELIABILITY_DIGEST_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
  });

  return task.result();
};

const chartOf = async (artifacts: Artifact[]) => {
  const chart = artifacts.find(({ name }) => name === "incidents.png");

  if (chart?.type !== "file") {
    throw new Error("Expected a file artifact named incidents.png");
  }

  return { mimeType: chart.mimeType, image: await chart.bytes() };
};

const digest = async (input: Record<string, unknown> = {}) =>
  artifactText(await digestArtifacts(input), "digest.md");

const alertIncident = (fields: Partial<IncidentRecord>): IncidentRecord =>
  Object.assign(new Incident(), {
    _id: new Types.ObjectId(),
    source: "alert" as const,
    title: "High CPU on web-1",
    status: "dismissed" as const,
    occurrences: 1,
    createdAt: new Date(),
    ...fields,
  });

describe("Reliability Digest", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
    network = undefined as unknown as FactoryNetwork;
  });

  it("lists the recurring incidents by fingerprint, the noisy alerts and the trends in its first digest", async () => {
    const latest = await seedRecurring();

    await seedNoisyAlert();
    await seed({ title: "Timeout in search", createdAt: daysAgo(1) });

    const report = await digest();

    expect(report).toContain("as the first digest of this repository");

    expect(report).toContain(
      "## Recurring incidents\n" +
        "- **TypeError in applyCoupon** (fingerprint `3f9a1c7e5b2d`): 2 incidents, 2 reports, latest fixed. " +
        `Latest incident id: ${latest._id.toString()}`,
    );

    expect(report).toContain(
      "## Noisy alerts\n" +
        "- **High CPU on checkout**: fired 4 times and led to no fix, latest dismissed.",
    );

    expect(report).toContain(
      "## Trends\n" +
        "| | This period | The period before |\n" +
        "| --- | --- | --- |\n" +
        "| Incidents opened | 3 | 0 |",
    );

    expect(report).not.toContain("Timeout in search");

    expect(report).toContain(
      "No chart was drawn, since this factory agent isn't configured with the evidence sandbox.",
    );

    await expect(
      DigestModel.findOne({ repository: REPOSITORY }).lean(),
    ).resolves.toMatchObject({
      principal: PRINCIPAL,
      groups: expect.arrayContaining([
        expect.objectContaining({
          key: FINGERPRINT,
          incidents: 2,
          recurring: true,
          noisy: false,
        }),
      ]),
    });
  });

  it("says nothing changed when nothing did since the digest before, without opening a sandbox", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubSandbox();

    await seed({
      fingerprint: FINGERPRINT,
      status: "verified",
      createdAt: daysAgo(40),
    });

    await seed({
      fingerprint: FINGERPRINT,
      status: "verified",
      createdAt: daysAgo(35),
    });

    await seed({
      source: "alert",
      title: "High CPU on checkout",
      status: "dismissed",
      occurrences: 4,
      createdAt: daysAgo(33),
    });

    expect(await digest()).toContain("## Recurring incidents");

    const second = await digest();

    expect(second).toContain("Nothing changed since the previous digest");
    expect(second).toContain("the time since the previous digest.");
    expect(second).not.toContain("TypeError in applyCoupon");
    expect(second).not.toContain("High CPU on checkout");
    expect(second).not.toContain("## Chart");
    expect(sandbox.commands).toEqual([]);
  });

  it("reports only the groups that changed since the digest before, with what they were", async () => {
    await seedRecurring();

    const alert = await seedNoisyAlert();

    await digest();

    await seed({
      fingerprint: FINGERPRINT,
      status: "investigating",
      createdAt: new Date(),
    });

    const second = await digest();

    expect(second).toContain(
      "- **TypeError in applyCoupon** (fingerprint `3f9a1c7e5b2d`): 3 incidents, 3 reports, latest investigating. " +
        "At the previous digest: 2 incidents, 2 reports, latest fixed.",
    );

    expect(second).not.toContain("## Noisy alerts");
    expect(second).toContain("| Incidents opened | 1 | 0 |");

    await IncidentModel.updateOne(
      { _id: alert._id },
      { $inc: { occurrences: 2 } },
    );

    const third = await digest();

    expect(third).toContain(
      "- **High CPU on checkout**: fired 6 times and led to no fix, latest dismissed. " +
        "At the previous digest: 1 incident, 4 reports, latest dismissed.",
    );

    expect(third).not.toContain("## Recurring incidents");
  });

  it("reports a problem as recurring once it is filed again, as new since the digest before", async () => {
    await seed({ fingerprint: FINGERPRINT, status: "verified" });

    expect(await digest()).not.toContain("## Recurring incidents");

    await seed({ fingerprint: FINGERPRINT, createdAt: new Date() });

    expect(await digest()).toContain(
      "2 incidents, 2 reports, latest fixed. New since the previous digest.",
    );
  });

  it("counts a fix that didn't hold as recurring, and an alert that led to a fix as not noisy", async () => {
    await seed({
      fingerprint: FINGERPRINT,
      status: "recurred",
      recurredAt: daysAgo(1),
    });

    await seed({
      source: "alert",
      title: "High CPU on checkout",
      status: "fixed",
      occurrences: 5,
    });

    const report = await digest();

    expect(report).toContain("1 incident, 1 report, latest recurred.");
    expect(report).toContain("| Errors back after a fix | 1 | 0 |");
    expect(report).not.toContain("## Noisy alerts");
  });

  it("reads only the requester's incidents of the repository", async () => {
    await seed({ principal: "guest:bob", fingerprint: FINGERPRINT });
    await seed({ principal: "guest:bob", fingerprint: FINGERPRINT });
    await seed({ repository: "acme/other", fingerprint: FINGERPRINT });
    await seed({ repository: "acme/other", fingerprint: FINGERPRINT });

    expect(await digest()).toContain(
      "The factory holds no recurring incident, noisy alert or incident activity for this repository yet.",
    );
  });

  it("draws the trends with obs chart in the sandbox, and delivers the PNG", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubSandbox();
    const png = Uint8Array.from([...PNG_SIGNATURE, 1, 2, 3]);

    sandbox.on(/^obs chart /, () => {
      sandbox.files.set(
        `${WORKSPACE_LAYOUT.project}/${DIGEST_CHART_FILE}`,
        png,
      );

      return { output: `view: ${DIGEST_CHART_FILE}` };
    });

    await seedRecurring();

    const artifacts = await digestArtifacts();
    const period = (await DigestModel.findOne().lean())!.digestedAt;

    expect(sandbox.commands).toEqual([
      `obs chart --metric ${DIGEST_METRIC_FILE} --title "Incidents per day" ` +
        `--mark "${new Date(period.getTime() - 7 * DAY_MS).toISOString()}=period start" --out ${DIGEST_CHART_FILE}`,
    ]);

    const csv = sandbox.files.get(
      `${WORKSPACE_LAYOUT.project}/${DIGEST_METRIC_FILE}`,
    ) as string;

    const rows = csv.trim().split("\n");

    expect(rows[0]).toBe("timestamp,series,value");

    expect(rows.slice(1).map((row) => row.split(",")[1])).toEqual(
      Array.from({ length: 14 }, () => "opened"),
    );

    expect(rows.slice(1).map((row) => row.split(",")[2])).toEqual([
      ...Array.from({ length: 11 }, () => "0"),
      "1",
      "0",
      "0",
    ]);

    expect(artifactText(artifacts, "digest.md")).toContain(
      "## Chart\nincidents.png shows each trend per day",
    );

    const chart = await chartOf(artifacts);

    expect(chart.mimeType).toBe("image/png");
    expect(chart.image).toEqual(png);
  });

  it("still delivers the digest when obs chart fails, saying why there is no chart", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubSandbox();

    sandbox.on(/^obs chart /, () => ({
      exitCode: 2,
      output: "obs: matplotlib isn't installed, so charts can't be drawn here",
    }));

    await seedRecurring();

    const artifacts = await digestArtifacts();

    expect(artifactText(artifacts, "digest.md")).toContain(
      "No chart was drawn, since obs chart failed: obs: matplotlib isn't installed, so charts can't be drawn here",
    );

    expect(artifactText(artifacts, "digest.md")).toContain(
      "## Recurring incidents",
    );

    expect(artifacts.map(({ name }) => name)).toEqual(["digest.md"]);
  });

  it.skipIf(!hasMatplotlib)(
    "writes a metric file and a command the real obs chart draws a PNG from",
    async () => {
      vi.stubEnv("E2B_API_KEY", "e2b-test-key");

      const sandbox = stubSandbox();
      const directory = await mkdtemp(join(tmpdir(), "digest-"));

      sandbox.on(/^obs chart /, async (script) => {
        const metric = join(directory, DIGEST_METRIC_FILE);

        await mkdir(dirname(metric), { recursive: true });

        await writeFile(
          metric,
          sandbox.files.get(
            `${WORKSPACE_LAYOUT.project}/${DIGEST_METRIC_FILE}`,
          ) as string,
        );

        const { status, stdout, stderr } = spawnSync(
          "bash",
          ["-c", script.replace(/^obs /, `python3 ${OBS} `)],
          {
            cwd: directory,
            encoding: "utf8",
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
          },
        );

        if (status === 0) {
          sandbox.files.set(
            `${WORKSPACE_LAYOUT.project}/${DIGEST_CHART_FILE}`,
            new Uint8Array(await readFile(join(directory, DIGEST_CHART_FILE))),
          );
        }

        return { exitCode: status ?? -1, output: `${stdout}\n${stderr}` };
      });

      try {
        await seedRecurring();
        await seed({ recurredAt: daysAgo(1), status: "recurred" });

        const artifacts = await digestArtifacts();
        const { image } = await chartOf(artifacts);

        expect([...image.subarray(0, 4)]).toEqual(PNG_SIGNATURE);
        expect(image.length).toBeGreaterThan(10_000);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("runs on a cron schedule, and rejects a trigger", async () => {
    network = await connectFactoryNetwork();

    const schedule = await network.requester.schedule(
      AGENT_ADDRESS,
      "Digest weekly",
      {
        skill: RELIABILITY_DIGEST_SKILL_NAME,
        cron: { expression: "0 9 * * 1" },
        input: { repository: REPOSITORY },
      },
    );

    await schedule.end();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Digest", {
        skill: RELIABILITY_DIGEST_SKILL_NAME,
        trigger: {
          name: ISSUE_ASSIGNED_TRIGGER_NAME,
          config: { repository: REPOSITORY, label: "factory" },
        },
        input: { repository: REPOSITORY },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});

describe("digest utilities", () => {
  it("groups incidents without a fingerprint by their source and title, whatever numbers the title carries", () => {
    const groups = groupIncidents([
      alertIncident({ title: "High CPU on web-1" }),
      alertIncident({ title: "High CPU on web-2" }),
      alertIncident({ title: "High CPU on web-3", occurrences: 2 }),
      alertIncident({ title: "High CPU on web-4", source: "error" }),
    ]);

    expect(
      groups.map(({ incidents, reports, noisy }) => [
        incidents,
        reports,
        noisy,
      ]),
    ).toEqual([
      [3, 4, true],
      [1, 1, false],
    ]);
  });

  it("covers the time since the digest before, and never more than 30 days", () => {
    const now = new Date("2026-11-26T00:00:00Z");

    expect(digestPeriod(now, undefined, 7)).toEqual({
      from: new Date("2026-11-19T00:00:00Z"),
      to: now,
      sincePrevious: false,
    });

    expect(digestPeriod(now, new Date("2026-11-24T00:00:00Z"), 7)).toEqual({
      from: new Date("2026-11-24T00:00:00Z"),
      to: now,
      sincePrevious: true,
    });

    expect(digestPeriod(now, new Date("2026-09-01T00:00:00Z"), 7)).toEqual({
      from: new Date("2026-10-27T00:00:00Z"),
      to: now,
      sincePrevious: false,
    });
  });
});
