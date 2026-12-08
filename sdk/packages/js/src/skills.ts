import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { AgentJamError, describeError } from "./errors.js";
import type { Skill } from "./types.js";

const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseYaml = (yaml: string, file: string): unknown => {
  try {
    return parse(yaml);
  } catch (error) {
    throw new AgentJamError(
      `${file} has invalid YAML frontmatter: ${describeError(error)}`,
      { cause: error },
    );
  }
};

const field = (
  metadata: Record<string, unknown>,
  name: string,
  file: string,
) => {
  const value = metadata[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new AgentJamError(
      `${file} needs a non-empty "${name}" in its frontmatter`,
    );
  }

  return value.trim();
};

const parseSkill = (markdown: string, file: string): Skill => {
  const yaml = frontmatter.exec(markdown)?.[1];
  if (yaml === undefined) {
    throw new AgentJamError(
      `${file} must start with YAML frontmatter between --- lines`,
    );
  }

  const metadata = parseYaml(yaml, file);
  if (!isMapping(metadata)) {
    throw new AgentJamError(`${file} frontmatter must be a YAML mapping`);
  }

  return {
    name: field(metadata, "name", file),
    description: field(metadata, "description", file),
  };
};

/**
 * Loads the skills in `directory`, where each subdirectory is an Agent Skills folder with a
 * `SKILL.md`. Only the frontmatter's `name` and `description` are advertised.
 *
 * @param directory The path of the folder containing the skill folders.
 * @returns The skills, sorted by folder name.
 * @throws {AgentJamError} If a `SKILL.md` lacks valid frontmatter with a `name` and `description`.
 */
export const loadSkills = async (directory: string): Promise<Skill[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const folders = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();

  return Promise.all(
    folders.map(async (folder) => {
      const file = join(directory, folder, "SKILL.md");
      return parseSkill(await readFile(file, "utf8"), file);
    }),
  );
};
