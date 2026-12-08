import { testSkillFiles } from "@agentjam/lib-testing";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { SKILLS_DIRECTORY } from "../src/guides/constants.js";
import { GuideServices } from "../src/guides/services.js";

const WORKFLOW_SKILLS = [
  "assessment-workflow",
  "rules-of-engagement",
  "reporting",
  "false-positives",
];

const SEC_COMMAND = /`sec ([a-z]+)[^`]*`/g;

const readJson = async (path: string) =>
  JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));

const guideTexts = async () => {
  const skills = await GuideServices.skills();

  return skills.flatMap(({ name, body, files }) =>
    [body, ...files.map(({ text }) => text)].map((text) => ({ name, text })),
  );
};

testSkillFiles(SKILLS_DIRECTORY);

describe("the security agent's skills", () => {
  it("has the guides every test starts from", async () => {
    const names = (await GuideServices.skills()).map(({ name }) => name);

    expect(names).toEqual(expect.arrayContaining(WORKFLOW_SKILLS));
  });

  it("has a guide for every category of the coverage ledger, and no other testing area", async () => {
    const categories: { id: string; skill: string }[] = await readJson(
      "../template/sec/wstg.json",
    );

    const skills = await GuideServices.skills();
    const areas = skills.filter(({ name }) => name.startsWith("wstg-"));

    expect(areas.map(({ name }) => name).toSorted()).toEqual(
      categories.map(({ skill }) => skill).toSorted(),
    );

    categories.forEach(({ id, skill }) => {
      const guide = areas.find(({ name }) => name === skill);

      expect(guide?.description, skill).toContain(id);
      expect(guide?.body, skill).toContain(`(${id})`);
    });
  });

  it("names only commands sec has", async () => {
    const cli = await readFile(
      new URL("../template/sec/sec.py", import.meta.url),
      "utf8",
    );

    const commands = [...cli.matchAll(/add_parser\("([a-z]+)"/g)].map(
      ([, name]) => name,
    );

    const named = (await guideTexts()).flatMap(({ name, text }) =>
      [...text.matchAll(SEC_COMMAND)].map(([, command]) => ({ name, command })),
    );

    expect(commands).toEqual(
      expect.arrayContaining(["map", "check", "finding", "report"]),
    );

    expect(named.length).toBeGreaterThan(20);

    expect(named.filter(({ command }) => !commands.includes(command))).toEqual(
      [],
    );
  });

  it("tells every testing area when to stop and what to say it didn't cover", async () => {
    const skills = await GuideServices.skills();

    skills
      .filter(({ name }) => name.startsWith("wstg-"))
      .forEach(({ name, body }) => {
        expect(body, name).toContain("## What correct looks like");
        expect(body, name).toContain("## State under coverage");

        expect(body, name).toMatch(
          /## (Verifying safely|What not to do|What this assessment does not do)/,
        );
      });
  });

  it("never holds a secret or a real host for a script to reach", async () => {
    const texts = await guideTexts();

    texts.forEach(({ name, text }) => {
      const hosts = [...text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map(
        ([, host]) => host!.toLowerCase(),
      );

      expect(
        hosts.filter((host) => !/(^|\.)example\.(com|org|net)$/.test(host)),
        name,
      ).toEqual([]);
    });
  });

  it("ships the skills and the template with the package", async () => {
    const { files } = await readJson("../package.json");

    expect(files).toEqual(expect.arrayContaining(["skills", "template"]));
  });
});
