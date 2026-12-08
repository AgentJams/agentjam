import { testSkillFiles } from "@agentjam/lib-testing";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CRAFT_SKILLS_DIR } from "../src/craft/constants.js";
import { CraftServices } from "../src/craft/services.js";

const SKILLS = [
  "brand-and-color",
  "compositing",
  "composition-authoring",
  "diagrams",
  "edit-feels",
  "editing-workflow",
  "failure-modes",
  "footage-tools",
  "kinetic-type",
  "motion",
  "recreating-ui",
];

const STARTER_PARTS = [
  "__ID__",
  "__DURATION__",
  "__WIDTH__",
  "__HEIGHT__",
  'window.__timelines["__ID__"] = tl;',
  'href="tokens.css"',
  'href="studio/fonts.css"',
  'src="studio/gsap/gsap.min.js"',
  'src="kit.js"',
];

testSkillFiles(CRAFT_SKILLS_DIR);

describe("craft skills", () => {
  it("ships the skills directory with the deployed agent", () => {
    const { files } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );

    expect(files).toContain("skills");
    expect(CRAFT_SKILLS_DIR).toMatch(/agents\/video\/skills\/$/);
  });

  it("loads every skill, named after its directory, with a description, a guide and its files", async () => {
    const skills = await CraftServices.skills();

    expect(skills.map(({ name }) => name)).toEqual(SKILLS);

    skills.forEach(({ description, body, files }) => {
      expect(description.length).toBeGreaterThan(40);
      expect(description).not.toContain("\n");
      expect(body).toMatch(/^# /);
      expect(files.length).toBeGreaterThan(0);
    });
  });

  it("gives every starter the parts vid new fills in and the renderer requires", async () => {
    const skills = await CraftServices.skills();

    const starters = skills.flatMap(({ files }) =>
      files.filter(({ path }) => path.startsWith("starters/")),
    );

    expect(starters.length).toBeGreaterThanOrEqual(9);

    starters.forEach(({ path, text }) => {
      expect(
        STARTER_PARTS.filter((part) => !text.includes(part)),
        path,
      ).toEqual([]);

      expect(text, path).not.toMatch(/https?:\/\//);
    });
  });

  it("keeps the skills free of the helpers a renderer can't repeat", async () => {
    const skills = await CraftServices.skills();

    const starters = skills.flatMap(({ files }) =>
      files.filter(({ path }) => path.startsWith("starters/")),
    );

    starters.forEach(({ path, text }) => {
      expect(text, path).not.toMatch(
        /Math\.random\(|setTimeout\(|setInterval\(|requestAnimationFrame\(|Date\.now\(/,
      );
    });
  });
});
