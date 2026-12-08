import { judgeRows, seededRows, type LedgerRow } from "@agentjam/lib-harness";
import { createHash } from "node:crypto";
import { COVERED_STATUSES, UNSET_COVERAGE } from "./constants.js";
import type { CoverageRow, Evidence } from "./types.js";

export const evidenceKey = ({ finding, script, exitCode, output }: Evidence) =>
  // WARNING: the requests are left out of the key, since their times differ every run.
  createHash("sha256")
    .update(JSON.stringify([finding, script, exitCode, output]))
    .digest("hex");

export const coverageLedger = (coverage: CoverageRow[]): LedgerRow[] =>
  judgeRows(
    seededRows({
      rows: coverage.map(({ id, name }) => ({
        id,
        text: `${name} was tested`,
      })),
    }),
    coverage
      .filter(({ status }) => status !== UNSET_COVERAGE)
      .map(({ id, status, note }) => ({
        id,
        pass: COVERED_STATUSES.includes(status),
        note: `${status}: ${note}`,
      })),
  );

export const batches = <Item>(items: Item[], size: number): Item[][] =>
  items.length === 0
    ? []
    : [items.slice(0, size), ...batches(items.slice(size), size)];

export const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
