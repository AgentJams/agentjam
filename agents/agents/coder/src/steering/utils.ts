import type { IncomingMessage } from "@agentjam/sdk";
import { CHANGE_FILE_PATTERN } from "./constants.js";
import type { Change } from "./types.js";

export const constructChange = ({ id, text }: IncomingMessage): Change => ({
  id,
  text,
  receivedAt: new Date(),
});

export const isApplied = ({ appliedAt }: Change) => appliedAt !== undefined;

export const constructChangeFileName = (index: number) =>
  `${String(index).padStart(4, "0")}.json`;

export const parseChangeIndex = (fileName: string) => {
  const match = CHANGE_FILE_PATTERN.exec(fileName);

  return match ? Number(match[1]) : undefined;
};

export const countChanges = (changes: Change[]) =>
  `${changes.length} ${changes.length === 1 ? "change" : "changes"}`;
