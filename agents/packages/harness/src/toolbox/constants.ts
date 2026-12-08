export const DEFAULT_SHELL_SECONDS = 120;
export const MAX_SHELL_SECONDS = 900;
export const MAX_VIEWED_IMAGES = 2;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_TEXT_FILE_CHARS = 20_000;

// INVARIANT: a command that makes an image for the model to look at prints it as a line of this form.
export const VIEW_LINE = /^view: (\S+)$/gm;

export const IMAGE_MEDIA_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};
