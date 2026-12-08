import type { UploadLimits } from "./types.js";

const MEGABYTE = 1024 * 1024;

export const DEFAULT_UPLOAD_LIMITS: UploadLimits = {
  files: 10,
  fileBytes: 20 * MEGABYTE,
  totalBytes: 50 * MEGABYTE,
};

export const LARGE_UPLOAD_LIMITS: UploadLimits = {
  files: 25,
  fileBytes: 100 * MEGABYTE,
  totalBytes: 500 * MEGABYTE,
};

// INVARIANT: each earlier task of a chain costs a recall from the relay, so only the latest are searched for files.
export const MAX_RECALLED_TASKS = 10;

export const FALLBACK_UPLOAD_NAME = "file";

export const UPLOADS_COPY_NOTE =
  "These are the requester's originals, kept beside the project. Copy one into the project before you change it.";

export const CHAIN_FILES_NOTE =
  "A follow-up gets the files attached earlier in its chain too, the newest of each name, so it needs to attach only what's new.";
