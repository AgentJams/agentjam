import { SkillCommands } from "@agentjam/lib-harness";
import { testSkillFiles } from "@agentjam/lib-testing";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { hypothesisLedgerSchema } from "../src/investigation/types.js";
import {
  FEATURE_PLAYBOOKS,
  INVESTIGATION_PLAYBOOKS,
  PLAYBOOKS_DIR,
} from "../src/playbooks/constants.js";
import { PlaybookServices } from "../src/playbooks/services.js";
import { TOOLBOX_WORDING } from "../src/toolbox/constants.js";

const JSON_BLOCK = /```json\n([\s\S]*?)```/;

testSkillFiles(PLAYBOOKS_DIR);

describe("the factory's skills", () => {
  it("has every skill the investigation and the feature plan name", async () => {
    const names = (await SkillCommands.load(PLAYBOOKS_DIR)).map(
      ({ name }) => name,
    );

    expect(names).toEqual(
      expect.arrayContaining([
        ...INVESTIGATION_PLAYBOOKS,
        ...FEATURE_PLAYBOOKS,
      ]),
    );

    expect(
      (await PlaybookServices.forInvestigation()).map(({ name }) => name),
    ).toEqual(INVESTIGATION_PLAYBOOKS.toSorted());

    expect(
      (await PlaybookServices.forFeatures()).map(({ name }) => name),
    ).toEqual(FEATURE_PLAYBOOKS);
  });

  it("gives the investigation the skill file its toolbox names as an example", async () => {
    const files = (await PlaybookServices.forInvestigation()).flatMap(
      ({ files: skillFiles }) => skillFiles.map(({ path }) => path),
    );

    expect(files).toContain(TOOLBOX_WORDING.skillFile);
  });

  it("shows a hypothesis ledger the finish gate would read", async () => {
    const reference = await readFile(
      `${PLAYBOOKS_DIR}root-cause-analysis/references/hypothesis-ledger.md`,
      "utf8",
    );

    const { hypotheses } = hypothesisLedgerSchema.parse(
      JSON.parse(JSON_BLOCK.exec(reference)?.[1] ?? ""),
    );

    expect(hypotheses.map(({ status }) => status)).toEqual([
      "supported",
      "refuted",
      "untested",
    ]);
  });
});
