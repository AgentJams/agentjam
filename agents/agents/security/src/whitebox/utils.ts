import { createHash } from "node:crypto";

export const archiveHash = (archive: Uint8Array) =>
  createHash("sha256").update(archive).digest("hex");
