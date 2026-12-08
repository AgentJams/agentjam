import type { LedgerRow } from "@agentjam/lib-harness";
import { createHash } from "node:crypto";

export const reviewFingerprint = (report: string, rows: LedgerRow[]) =>
  createHash("sha256")
    .update(JSON.stringify([report, ...rows.map(({ id, text }) => [id, text])]))
    .digest("hex");
