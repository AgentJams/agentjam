import { posix } from "node:path";
import { KEPT_FOR_MS } from "../workspace/constants.js";
import { FALLBACK_UPLOAD_NAME, UPLOADS_COPY_NOTE } from "./constants.js";
import type { UploadLimits, Uploads } from "./types.js";

export const sizeText = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;

export const uploadName = (name: string, taken: string[]) => {
  const base =
    posix
      .basename(name.replaceAll("\\", "/"))
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^\.+/, "") || FALLBACK_UPLOAD_NAME;

  const extension = posix.extname(base);
  const stem = base.slice(0, base.length - extension.length);
  const numbered = taken.map((_, index) => `${stem}-${index + 2}${extension}`);

  return [base, ...numbered].find((candidate) => !taken.includes(candidate))!;
};

export const uploadNames = (files: { name: string }[]) =>
  files.reduce<string[]>(
    (names, { name }) => [...names, uploadName(name, names)],
    [],
  );

export const uploadsNote = ({ taken, skipped }: Uploads, project: string) =>
  taken.length + skipped.length === 0
    ? ""
    : [
        ...taken.map(
          ({ path, bytes }) =>
            `- ${posix.relative(project, path)} (${sizeText(bytes)})`,
        ),
        ...skipped.map(
          ({ name, problem }) => `- ${name} wasn't taken. ${problem}`,
        ),
        ...(taken.length > 0 ? ["", UPLOADS_COPY_NOTE] : []),
      ].join("\n");

export const uploadLimitsText = ({
  files,
  fileBytes,
  totalBytes,
}: UploadLimits) =>
  `up to ${files} files, at most ${sizeText(fileBytes)} each and ${sizeText(totalBytes)} together`;

export const keptSandboxText = (condition = "") =>
  `A one-off task's sandbox is kept for ${KEPT_FOR_MS / (24 * 60 * 60 * 1000)} days after it ends, however it ended, ` +
  `and the first follow-up of it${condition} goes on there, with everything the task left.`;
