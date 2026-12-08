import type { Script } from "../script/types.js";
import { CHECKPOINTS_BY_LEVEL } from "./constants.js";
import type {
  CheckpointDecision,
  CheckpointKey,
  CheckpointLevel,
  CheckpointOption,
  ParsedReply,
} from "./types.js";

export const asksAt = (level: CheckpointLevel, key: CheckpointKey) =>
  CHECKPOINTS_BY_LEVEL[level].includes(key);

export const toDecision = (
  parsed: ParsedReply,
  reply: string,
  options: CheckpointOption[],
): CheckpointDecision => {
  const revision: CheckpointDecision = {
    action: "revise",
    notes: parsed.notes?.trim() || reply,
    sceneNumbers: parsed.sceneNumbers,
    changesNarration: parsed.changesNarration,
  };

  switch (parsed.action) {
    case "approve":
      return { action: "approve" };

    case "choose": {
      const option = options.find(({ id }) => id === parsed.optionId);

      return option ? { action: "choose", optionId: option.id } : revision;
    }

    case "revise":
      return revision;

    default: {
      const unhandled: never = parsed.action;
      throw new Error(`Unhandled checkpoint action: ${String(unhandled)}`);
    }
  }
};

const tableCell = (text: string) =>
  text.replaceAll("|", "\\|").replaceAll("\n", " ");

export const scriptTable = (script: Script) =>
  [
    `# ${script.title}`,
    "",
    "| Scene | Beat | Narration | Visuals | On-screen text |",
    "| --- | --- | --- | --- | --- |",
    ...script.scenes
      .flatMap(({ number, title, beats }) =>
        beats.map(({ id, narration, visuals, onScreenText }) =>
          [
            `${number}. ${title}`,
            id,
            narration,
            visuals,
            onScreenText.join(" / "),
          ]
            .map(tableCell)
            .join(" | "),
        ),
      )
      .map((row) => `| ${row} |`),
  ].join("\n");
