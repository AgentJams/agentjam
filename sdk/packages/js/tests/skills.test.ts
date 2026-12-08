import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryRelay } from "../src/index.js";
import { loadSkills } from "../src/skills.js";
import { launch } from "./helpers.js";

let directory: string;

const addSkill = async (folder: string, markdown: string) => {
  await mkdir(join(directory, folder));
  await writeFile(join(directory, folder, "SKILL.md"), markdown);
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "agentjam-skills-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("loadSkills", () => {
  it("reads the name and description of every skill folder, in name order", async () => {
    await addSkill(
      "translate",
      "---\nname: translate\ndescription: Translate text to French\nlicense: MIT\n---\n\n# Steps\n",
    );

    await addSkill(
      "summarize",
      "---\r\nname: summarize\r\ndescription: >\r\n  Summarize long\r\n  documents\r\n---\r\n",
    );

    await writeFile(join(directory, "README.md"), "Not a skill");

    expect(await loadSkills(directory)).toEqual([
      { name: "summarize", description: "Summarize long documents" },
      { name: "translate", description: "Translate text to French" },
    ]);
  });

  it("returns no skills for an empty directory", async () => {
    expect(await loadSkills(directory)).toEqual([]);
  });

  it("rejects a SKILL.md without frontmatter", async () => {
    await addSkill("translate", "# Translate\n");

    await expect(loadSkills(directory)).rejects.toThrow(
      "must start with YAML frontmatter",
    );
  });

  it("rejects frontmatter that isn't a mapping", async () => {
    await addSkill("translate", "---\n- translate\n---\n");

    await expect(loadSkills(directory)).rejects.toThrow(
      "must be a YAML mapping",
    );
  });

  it("rejects invalid YAML, naming the file", async () => {
    await addSkill("translate", "---\nname: [translate\n---\n");

    await expect(loadSkills(directory)).rejects.toThrow(
      `${join(directory, "translate", "SKILL.md")} has invalid YAML frontmatter`,
    );
  });

  it.each([
    ["name", "---\ndescription: Translate text\n---\n"],
    ["description", "---\nname: translate\ndescription: '  '\n---\n"],
  ])("requires a non-empty %s", async (field, markdown) => {
    await addSkill("translate", markdown);

    await expect(loadSkills(directory)).rejects.toThrow(
      `needs a non-empty "${field}"`,
    );
  });

  it("rejects a skill folder without a SKILL.md", async () => {
    await mkdir(join(directory, "translate"));

    await expect(loadSkills(directory)).rejects.toThrow("SKILL.md");
  });

  it("advertises loaded skills on the agent's card", async () => {
    await addSkill(
      "translate",
      "---\nname: translate\ndescription: Translate text\n---\n",
    );

    const relay = new MemoryRelay();
    await launch({
      name: "translator",
      skills: await loadSkills(directory),
      network: relay,
    });

    const alice = await launch({ name: "alice", network: relay });

    const found = await alice.find({ skill: "translate" });

    expect(found.map((card) => card.name)).toEqual(["translator"]);
  });
});
