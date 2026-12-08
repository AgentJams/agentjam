import type { UploadLimits } from "@agentjam/lib-harness";
import type { AttachmentMatch } from "@agentjam/sdk";
import type { CanvasAspect } from "./types.js";

export const MAX_EDIT_INSTRUCTIONS_CHARS = 4000;
export const MAX_EDIT_INPUT_SECONDS = 300;
export const MAX_EDIT_INPUT_BYTES = 5 * 1024 ** 3;

export const VIDEO_FILE_TYPES: AttachmentMatch[] = [
  ...[".mp4", ".m4v", ".mov", ".webm", ".mkv"].map((extension) => ({
    extension,
  })),
  ...["video/mp4", "video/quicktime", "video/webm", "video/x-matroska"].map(
    (mimeType) => ({ mimeType }),
  ),
];

export const PROJECT_FILE_TYPES: AttachmentMatch[] = [
  { extension: ".json" },
  { mimeType: "application/json" },
];

export const MAX_EDIT_IMAGES = 6;
export const MAX_EDIT_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const IMAGE_EXTENSION = /\.(png|jpe?g|webp)$/i;

export const CANVAS_ASPECTS = ["16:9", "9:16", "1:1"] as const;

export const CANVAS_SIZES: Record<
  CanvasAspect,
  { width: number; height: number }
> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
};

export const MAX_REFERENCE_FILES = 12;
export const MAX_REFERENCE_TEXT_BYTES = 512 * 1024;
export const MAX_REFERENCE_VIDEO_BYTES = 200 * 1024 ** 2;
export const REFERENCE_DOCUMENT_EXTENSION = /\.(md|markdown|txt)$/i;

export const REFERENCE_UPLOAD_LIMITS: UploadLimits = {
  files: MAX_REFERENCE_FILES,
  fileBytes: MAX_REFERENCE_VIDEO_BYTES,
  totalBytes: MAX_REFERENCE_FILES * MAX_REFERENCE_VIDEO_BYTES,
};

export const CODE_EXTENSION =
  /\.(tsx?|jsx?|mjs|cjs|css|scss|html?|svg|vue|svelte)$/i;
