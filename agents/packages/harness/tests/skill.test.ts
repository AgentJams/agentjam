import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { SkillCommands } from "../src/skill/commands.js";
import { SkillServices } from "../src/skill/services.js";
import { parseSkill, skillFiles, skillLines } from "../src/skill/utils.js";

const toolOptions = { toolCallId: "read", messages: [], context: {} };

const GUIDE =
  "---\nname: pacing\ndescription: How fast things move\n---\n\n# Pacing\n\nFast. See `references/tempo.md`.\n";

let directory: string;

const writeSkillFile = async (path: string, text: string) => {
  await mkdir(dirname(join(directory, path)), { recursive: true });
  await writeFile(join(directory, path), text);
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "skills-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true });
});

describe("skills", () => {
  it("loads every skill with the files beside its guide, sorted", async () => {
    await writeSkillFile("pacing/SKILL.md", GUIDE);
    await writeSkillFile("pacing/references/tempo.md", "# Tempo");
    await writeSkillFile("pacing/scripts/measure.py", "print('ok')");
    await writeSkillFile("pacing/notes.txt", "not part of the skill");

    await writeSkillFile(
      "color/SKILL.md",
      "---\nname: color\ndescription: Which colours to use\n---\n# Colour",
    );

    const skills = await SkillCommands.load(directory);

    expect(skills.map(({ name }) => name)).toEqual(["color", "pacing"]);

    expect(skills[1]).toMatchObject({
      description: "How fast things move",
      body: "# Pacing\n\nFast. See `references/tempo.md`.",
    });

    expect(skills[1]!.files).toEqual([
      { path: "references/tempo.md", text: "# Tempo" },
      { path: "scripts/measure.py", text: "print('ok')" },
    ]);

    expect(skillLines(skills)).toEqual([
      "color: Which colours to use",
      "pacing: How fast things move Files: references/tempo.md, scripts/measure.py",
    ]);
  });

  it("refuses a skill named differently from its directory", async () => {
    await writeSkillFile("tempo/SKILL.md", GUIDE);

    await expect(SkillCommands.load(directory)).rejects.toThrow(
      "The skill in skills/tempo is named pacing",
    );
  });

  it("reads a skill's header and body, and rejects a file without a header", () => {
    expect(parseSkill(GUIDE)).toEqual({
      name: "pacing",
      description: "How fast things move",
      body: "# Pacing\n\nFast. See `references/tempo.md`.",
    });

    expect(
      parseSkill(
        "---\nname: api\ndescription: Calls: how to make them\n---\n# API",
      ).description,
    ).toBe("Calls: how to make them");

    expect(() => parseSkill("# Pacing")).toThrow("--- header");

    expect(() =>
      parseSkill("---\nname: Pacing Guide\ndescription: x\n---\n# Pacing"),
    ).toThrow(ZodError);
  });

  it("reads a header value quoted the way YAML quotes it", () => {
    expect(
      parseSkill(
        '---\nname: "api"\ndescription: "Calls: how to \\"make\\" them"\n---\n# API',
      ),
    ).toMatchObject({
      name: "api",
      description: 'Calls: how to "make" them',
    });

    expect(
      parseSkill(
        "---\nname: api\ndescription: 'It''s how calls work'\n---\n# API",
      ).description,
    ).toBe("It's how calls work");
  });

  it("lays a skill out as the files it was read from, with its description quoted for a YAML reader", () => {
    const skill = {
      ...parseSkill(GUIDE),
      files: [{ path: "references/tempo.md", text: "# Tempo" }],
    };

    const tricky = { ...skill, description: 'Tempo: "fast" or slow' };

    expect(skillFiles(skill)).toEqual([
      {
        path: "pacing/SKILL.md",
        text: GUIDE.replace("How fast things move", '"How fast things move"'),
      },
      { path: "pacing/references/tempo.md", text: "# Tempo" },
    ]);

    expect(parseSkill(skillFiles(tricky)[0]!.text)).toEqual({
      name: "pacing",
      description: tricky.description,
      body: skill.body,
    });
  });

  it("returns a skill's guide through the tool and records that it was read", async () => {
    const skills = [{ ...parseSkill(GUIDE), files: [] }];
    const read: string[] = [];
    const readSkill = SkillServices.readSkillTool(skills, read);

    expect(await readSkill.execute!({ name: "pacing" }, toolOptions)).toContain(
      "# Pacing",
    );

    expect(await readSkill.execute!({ name: "pacing" }, toolOptions)).toContain(
      "Fast.",
    );

    expect(await readSkill.execute!({ name: "color" }, toolOptions)).toBe(
      "No skill is named color; the skills are pacing",
    );

    expect(read).toEqual(["pacing"]);
  });

  it("returns a file beside a skill's guide, named by the skill and the file's path", async () => {
    const skills = [
      {
        ...parseSkill(GUIDE),
        files: [{ path: "references/tempo.md", text: "# Tempo" }],
      },
    ];

    const read: string[] = [];
    const readSkill = SkillServices.readSkillTool(skills, read);

    expect(
      await readSkill.execute!(
        { name: "pacing/references/tempo.md" },
        toolOptions,
      ),
    ).toBe("# Tempo");

    expect(
      await readSkill.execute!(
        { name: "pacing/references/beat.md" },
        toolOptions,
      ),
    ).toBe(
      "No skill is named pacing/references/beat.md; the skills are pacing, pacing/references/tempo.md",
    );

    expect(read).toEqual(["pacing"]);
  });
});
