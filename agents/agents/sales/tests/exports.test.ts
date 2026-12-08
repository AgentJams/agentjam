import {
  artifactText,
  stubSandbox,
  type FakeSandbox,
} from "@agentjam/lib-testing";
import type { Artifact } from "@agentjam/sdk";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPORT_SKILL } from "../src/agent/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import { HAS_PYTHON, readSheet } from "./cli.js";
import { startNetwork } from "./network.js";
import { projectPath, runLeadsForReal, sandboxText } from "./sandbox.js";
import type { SalesNetwork } from "./types.js";

const HEADER =
  "First Name,Last Name,Email,Email Status,Job Title,Company,Website,Phone,LinkedIn URL,Location,Lead Source,Notes";

const PROSPECTS = [
  {
    name: "Ada Lovelace",
    firstName: "Ada",
    lastName: "Lovelace",
    title: "Head of Support",
    company: "Acme",
    companyDomain: "acme.com",
    linkedinUrl: "https://www.linkedin.com/in/ada-lovelace",
    location: "San Francisco",
    headline: "Head of Support at Acme",
    phone: "+1 415 555 0100",
    email: { address: "ada@acme.com", status: "valid", source: "apollo" },
    alternateEmails: [],
    enrichmentTrace: [{ step: "apollo", outcome: "found" }],
    rationale: "=cmd|' /C calc'!A0",
    score: 92,
  },
  { name: "Grace Hopper", email: "grace@globex.com", company: "Globex" },
  { name: "Linus Torvalds", email: null },
];

let network: SalesNetwork;
let sandbox: FakeSandbox;

const fileNamed = (artifacts: Artifact[], name: string) => {
  const file = artifacts.find(
    (artifact) => artifact.type === "file" && artifact.name === name,
  );

  if (file?.type !== "file") throw new Error(`Expected a file named ${name}`);

  return file;
};

beforeEach(async () => {
  sandbox = stubSandbox();
  network = await startNetwork();
});

afterEach(() => network.close());

describe("export", () => {
  it("writes the list with leads export in an offline sandbox and delivers both files", async () => {
    sandbox.on(/leads export/, () => {
      sandbox.files.set(projectPath("out/prospects.csv"), `${HEADER}\r\n`);

      sandbox.files.set(
        projectPath("out/prospects.xlsx"),
        new Uint8Array([80, 75, 3, 4]),
      );
    });

    const artifacts = await network.runTask(EXPORT_SKILL, {
      prospects: PROSPECTS,
      source: "Q3 list'; rm -rf ~ #",
    });

    const xlsx = fileNamed(artifacts, "prospects.xlsx");

    expect(JSON.parse(artifactText(artifacts, "export.json"))).toEqual({
      prospects: 3,
      withEmail: 2,
      files: ["prospects.csv", "prospects.xlsx"],
    });

    expect(await fileNamed(artifacts, "prospects.csv").text()).toBe(
      `${HEADER}\r\n`,
    );

    expect([...(await xlsx.bytes())]).toEqual([80, 75, 3, 4]);

    expect(xlsx.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );

    expect(JSON.parse(sandboxText(sandbox, "input/prospects.json")!)).toEqual({
      prospects: PROSPECTS,
    });

    expect(sandbox.commands).toEqual([
      "leads export input/prospects.json --csv out/prospects.csv --xlsx out/prospects.xlsx --source 'Q3 list'\\''; rm -rf ~ #'",
    ]);

    expect(vi.mocked(SandboxServices.open).mock.calls).toEqual([
      [expect.any(String)],
    ]);

    expect(vi.mocked(SandboxServices.close)).toHaveBeenCalledTimes(1);
  });

  it("fails with what the command said, and still closes the sandbox", async () => {
    sandbox.on(/leads export/, () => ({
      exitCode: 1,
      output: "error: input/prospects.json holds no prospects with a name\n",
    }));

    await expect(
      network.runTask(EXPORT_SKILL, { prospects: PROSPECTS }),
    ).rejects.toThrow(
      /The prospects couldn't be exported: error: input\/prospects.json holds no prospects with a name/,
    );

    expect(vi.mocked(SandboxServices.close)).toHaveBeenCalledTimes(1);
  });

  it("is refused on a schedule, without a sandbox, and without a prospect", async () => {
    const input = { prospects: PROSPECTS };

    const schedule = network.requester.schedule("sales", "Export", {
      skill: EXPORT_SKILL,
      input,
      cron: { expression: "0 9 * * 1" },
    });

    await expect(schedule).rejects.toThrow(
      /The "export" skill runs only as a one-off task, so it can't be scheduled on a cron/,
    );

    await expect(
      network.propose(EXPORT_SKILL, { prospects: [] }),
    ).rejects.toThrow(/doesn't match its schema/);

    vi.stubEnv("E2B_API_KEY", "");

    await expect(network.propose(EXPORT_SKILL, input)).rejects.toThrow(
      /"export" isn't available right now/,
    );
  });

  it.skipIf(!HAS_PYTHON)(
    "exports a prospect list for real, as a CSV and a workbook a CRM can import",
    async () => {
      runLeadsForReal(sandbox);

      const artifacts = await network.runTask(EXPORT_SKILL, {
        prospects: PROSPECTS,
        source: "Q3 list'; rm -rf ~ #",
      });

      const csv = (await fileNamed(artifacts, "prospects.csv").text())
        .replace(/^\uFEFF/, "")
        .split("\r\n");

      const workbook = join(
        mkdtempSync(join(tmpdir(), "export-")),
        "prospects.xlsx",
      );

      writeFileSync(
        workbook,
        await fileNamed(artifacts, "prospects.xlsx").bytes(),
      );

      const sheet = readSheet(workbook);

      expect(csv).toEqual([
        HEADER,
        "Ada,Lovelace,ada@acme.com,valid,Head of Support,Acme,acme.com,+1 415 555 0100," +
          "https://www.linkedin.com/in/ada-lovelace,San Francisco,Q3 list'; rm -rf ~ #,'=cmd|' /C calc'!A0",
        "Grace,Hopper,grace@globex.com,,,Globex,,,,,Q3 list'; rm -rf ~ #,",
        "Linus,Torvalds,,,,,,,,,Q3 list'; rm -rf ~ #,",
        "",
      ]);

      expect(sheet).toHaveLength(4);
      expect(sheet[0]).toEqual(HEADER.split(","));

      expect(sheet[1]).toEqual([
        "Ada",
        "Lovelace",
        "ada@acme.com",
        "valid",
        "Head of Support",
        "Acme",
        "acme.com",
        "+1 415 555 0100",
        "https://www.linkedin.com/in/ada-lovelace",
        "San Francisco",
        "Q3 list'; rm -rf ~ #",
        "=cmd|' /C calc'!A0",
      ]);

      expect(JSON.parse(artifactText(artifacts, "export.json"))).toMatchObject({
        prospects: 3,
        withEmail: 2,
      });
    },
  );
});
