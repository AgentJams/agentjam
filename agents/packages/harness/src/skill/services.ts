import { tool, type Tool } from "ai";
import {
  readGuideInputSchema,
  type ReadGuideInput,
  type Skill,
} from "./types.js";

class Services {
  public readSkillTool(
    skills: Skill[],
    read: string[],
  ): Tool<ReadGuideInput, string> {
    const readable = skills.flatMap(({ name, body, files }) => [
      { skill: name, name, text: body },
      ...files.map(({ path, text }) => ({
        skill: name,
        name: `${name}/${path}`,
        text,
      })),
    ]);

    return tool({
      description:
        "Reads one of the skills listed under Skills, returning its guide, or one of the files beside it, " +
        "named by the skill, a slash and the file's path",
      inputSchema: readGuideInputSchema,
      execute: async ({ name }) => {
        const found = readable.find(
          (candidate) => candidate.name === name.trim(),
        );

        if (!found)
          return `No skill is named ${name}; the skills are ${readable.map((candidate) => candidate.name).join(", ")}`;

        if (!read.includes(found.skill)) read.push(found.skill);

        return found.text;
      },
    });
  }
}

export const SkillServices = new Services();
