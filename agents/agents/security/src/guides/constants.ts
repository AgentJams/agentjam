import { fileURLToPath } from "node:url";

export const SKILLS_DIRECTORY = fileURLToPath(
  new URL("../../skills/", import.meta.url),
);

export const CODE_REVIEW_SKILL = "secure-code-review";
