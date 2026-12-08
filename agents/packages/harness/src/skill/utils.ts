import { skillHeaderSchema, type Skill, type SkillGuide } from "./types.js";

const SKILL_TEXT = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

const unquoted = (value: string) => {
  if (/^".*"$/.test(value)) return JSON.parse(value) as string;

  return /^'.*'$/.test(value)
    ? value.slice(1, -1).replaceAll("''", "'")
    : value;
};

export const parseSkill = (text: string): SkillGuide => {
  const match = SKILL_TEXT.exec(text.replaceAll("\r\n", "\n"));

  if (!match)
    throw new Error(
      "A skill file starts with a --- header holding its name and description",
    );

  const [, header, body] = match;

  const fields = Object.fromEntries(
    header!
      .split("\n")
      .map((line) => [
        line.slice(0, line.indexOf(":")).trim(),
        unquoted(line.slice(line.indexOf(":") + 1).trim()),
      ]),
  );

  return { ...skillHeaderSchema.parse(fields), body: body!.trim() };
};

export const skillText = ({ name, description, body }: SkillGuide) =>
  // INVARIANT: the description is written as a JSON string, which a YAML reader such as pi reads as
  // given, colons and quotes included, and which parseSkill reads back.
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;

export const skillFiles = (skill: Skill) => [
  { path: `${skill.name}/SKILL.md`, text: skillText(skill) },
  ...skill.files.map(({ path, text }) => ({
    path: `${skill.name}/${path}`,
    text,
  })),
];

export const skillLines = (skills: Skill[]) =>
  skills.map(
    ({ name, description, files }) =>
      `${name}: ${description}${files.length > 0 ? ` Files: ${files.map(({ path }) => path).join(", ")}` : ""}`,
  );
