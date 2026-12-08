import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { SKILL_FILE, SKILL_FILE_DIRS } from "./constants.js";
import type { Skill, SkillFile } from "./types.js";
import { parseSkill } from "./utils.js";

class Commands {
  public async load(directory: string): Promise<Skill[]> {
    const entries = await readdir(directory, { withFileTypes: true });

    const names = entries
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .toSorted();

    return Promise.all(
      names.map(async (name) => {
        const skill = parseSkill(
          await readFile(join(directory, name, SKILL_FILE), "utf8"),
        );

        if (skill.name !== name)
          throw new Error(`The skill in skills/${name} is named ${skill.name}`);

        return { ...skill, files: await this.files(join(directory, name)) };
      }),
    );
  }

  private async files(skillDirectory: string): Promise<SkillFile[]> {
    const found = await Promise.all(
      SKILL_FILE_DIRS.map(async (folder) => {
        const entries = await readdir(join(skillDirectory, folder), {
          withFileTypes: true,
          recursive: true,
        }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];

          throw error;
        });

        return Promise.all(
          entries
            .filter((entry) => entry.isFile())
            .map(async (entry) => {
              const file = join(entry.parentPath, entry.name);

              return {
                path: relative(skillDirectory, file).replaceAll("\\", "/"),
                text: await readFile(file, "utf8"),
              };
            }),
        );
      }),
    );

    return found.flat().toSorted((a, b) => a.path.localeCompare(b.path));
  }
}

export const SkillCommands = new Commands();
