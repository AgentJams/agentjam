import type { LedgerRow } from "@agentjam/lib-harness";
import {
  findRecappedFile,
  type IncomingTask,
  type TaskRecap,
} from "@agentjam/sdk";
import { PROJECT_PACK_NAME } from "../research/constants.js";
import { MAX_AMENDED_ROWS } from "./constants.js";
import type { Amendment } from "./types.js";

export const projectPack = ({
  attachments,
  previous,
}: Pick<IncomingTask, "attachments" | "previous">) =>
  attachments.find(({ name }) => name === PROJECT_PACK_NAME) ??
  findRecappedFile(previous, PROJECT_PACK_NAME);

export const earlierReport = async ({
  artifacts,
}: Pick<TaskRecap, "artifacts">) => {
  const report = artifacts.find(
    (artifact) => artifact.type === "text" && artifact.name === undefined,
  );

  return report?.type === "text" ? report.read() : undefined;
};

export const amendmentProblems = (
  { added, retired }: Amendment,
  rows: LedgerRow[],
) => {
  const unknown = retired.filter((id) => !rows.some((row) => row.id === id));
  const kept = rows.length - (retired.length - unknown.length);

  return [
    ...unknown.map(
      (id) => `The amendment retires ${id}, which isn't a row of the ledger`,
    ),
    ...(kept + added.length > MAX_AMENDED_ROWS
      ? [
          `The ledger would hold ${kept + added.length} rows, and it may hold ${MAX_AMENDED_ROWS}: add fewer, or fold several into one`,
        ]
      : []),
    ...(kept + added.length === 0
      ? ["The amendment leaves the ledger empty: keep or add at least one row"]
      : []),
  ];
};
