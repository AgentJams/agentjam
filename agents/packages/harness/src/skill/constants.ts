export const SKILL_FILE = "SKILL.md";
export const SKILL_NAME = /^[a-z0-9-]+$/;

// INVARIANT: a skill's guide points to its other files by these directories: references/ holds what
// to read, starters/ what to copy, and scripts/ what to run.
export const SKILL_FILE_DIRS = ["references", "starters", "scripts"];
