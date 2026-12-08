export const MAX_GUIDANCE_FILES = 3;
export const MAX_GUIDANCE_TEXT_BYTES = 1024 * 1024;
export const MAX_GUIDANCE_TEXT_CHARS = 20_000;
export const MAX_GUIDANCE_PDF_BYTES = 10 * 1024 * 1024;
export const TEXT_GUIDANCE_EXTENSION = /\.(txt|md|markdown)$/i;
export const TEXT_GUIDANCE_MIME_TYPES = ["text/plain", "text/markdown"];
export const PDF_EXTENSION = /\.pdf$/i;
export const PDF_MIME_TYPE = "application/pdf";

export const MIN_TAKE_SCORE = 0.6;
export const MAX_TAKES_PER_PHRASE = 4;
