import { fileURLToPath } from "node:url";

export const CRAFT_SKILLS_DIR = fileURLToPath(
  new URL("../../skills/", import.meta.url),
);

export const ICP_SKILL = "icp-definition";
export const LEAD_SCORING_SKILL = "lead-scoring";
export const COLD_EMAIL_SKILL = "cold-email";
