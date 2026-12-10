import type { OutputLimits } from "./types.js";

const MEGABYTE = 1024 * 1024;

export const DEFAULT_OUTPUT_LIMITS: OutputLimits = {
  files: 10,
  fileBytes: 50 * MEGABYTE,
  totalBytes: 200 * MEGABYTE,
};

export const OUTPUT_ARTIFACT_KEY_PREFIX = "output-";

export const LIST_FORMAT = new Intl.ListFormat("en", { type: "conjunction" });

// INVARIANT: the SDK caps an artifact's key at 256 characters, which the prefix and the file's name must fit.
export const MAX_OUTPUT_NAME_LENGTH = 240;

export const DEFAULT_OUTPUT_TYPE = "application/octet-stream";

export const NOT_TEXT_PROBLEM =
  "Only text files are delivered from this task, since each is checked for secrets first.";

export const TEXT_OUTPUT_TYPES = new Set([
  "application/json",
  "application/x-subrip",
  "image/svg+xml",
]);

export const OUTPUT_FILE_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  html: "text/html",
  csv: "text/csv",
  json: "application/json",
  md: "text/markdown",
  txt: "text/plain",
  srt: "application/x-subrip",
  vtt: "text/vtt",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  zip: "application/zip",
};
