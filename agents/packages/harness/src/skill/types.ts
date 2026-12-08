import { z } from "zod";
import { SKILL_NAME } from "./constants.js";

export const skillHeaderSchema = z.object({
  name: z.string().regex(SKILL_NAME),
  description: z.string().min(1),
});

/** One of a skill's own files beside its guide: a reference to read, a starter to copy, or a script to run. */
export interface SkillFile {
  path: string;
  text: string;
}

/** A guide a model can read while it works, from `skills/<name>/SKILL.md`, with the files beside it. */
export type Skill = z.infer<typeof skillHeaderSchema> & {
  body: string;
  files: SkillFile[];
};

export type SkillGuide = Omit<Skill, "files">;

export const readGuideInputSchema = z.object({
  name: z
    .string()
    .describe(
      "The name of the skill to read, as listed under Skills, or `<skill>/<path>` for one of its files",
    ),
});

export type ReadGuideInput = z.infer<typeof readGuideInputSchema>;
