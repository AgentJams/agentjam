import { describe, expect, it } from "vitest";
import { missingSkillFiles } from "../src/index.js";

const guide = (body: string) => ({
  name: "build",
  description: "How to build the repository",
  body,
  files: [
    {
      path: "references/flags.md",
      text: "# Flags\n\nSee `deploy/scripts/ship.sh`.",
    },
  ],
});

describe("missingSkillFiles", () => {
  it("finds a file a guide or its references name that no skill holds", () => {
    const skill = guide(
      "# Build\n\nRead `references/flags.md`, then run `scripts/build.sh`.",
    );

    expect(missingSkillFiles([skill])).toEqual([
      "build/scripts/build.sh",
      "deploy/scripts/ship.sh",
    ]);
  });

  it("leaves out the paths a fenced code block names, which are the repository's", () => {
    const skill = guide(
      "# Build\n\nRead `references/flags.md`.\n\n```markdown\nRun `scripts/build.sh` first.\n```\n\n~~~\n`starters/app.json`\n~~~\n",
    );

    expect(missingSkillFiles([{ ...skill, files: [] }])).toEqual([
      "build/references/flags.md",
    ]);
  });
});
