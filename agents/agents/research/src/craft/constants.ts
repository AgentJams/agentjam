import { fileURLToPath } from "node:url";

// INVARIANT: package.json lists skills/ in its files, so the deployed agent ships them beside dist/.
export const CRAFT_SKILLS_DIR = fileURLToPath(
  new URL("../../skills/", import.meta.url),
);
