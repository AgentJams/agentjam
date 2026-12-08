export const TRACE_TTL_SECONDS = 30 * 24 * 60 * 60;

export const MAX_STORED_STRING_CHARS = 50_000;

export const MAX_STORED_DEPTH = 40;

export const MAX_EVENT_BYTES = 4_000_000;

export const MAX_CONVERSATION_BYTES = 12_000_000;

export const MAX_ERROR_CAUSE_DEPTH = 3;

export const FLUSH_EVENTS = 50;

export const FLUSH_INTERVAL_MS = 1000;

export const CLOSE_TIMEOUT_MS = 10_000;

export const DEFAULT_CONVERSATIONS = ["director"];

export const MEDIA_PART_TYPES = new Set([
  "image",
  "file",
  "image-data",
  "image-url",
  "file-data",
  "file-url",
  "media",
]);

export const MEDIA_PART_FIELDS = ["image", "data", "url"];

export const REQUEST_ID_HEADERS = ["x-request-id", "request-id"];

export const REGISTRY_KEY: unique symbol = Symbol.for(
  "agentjam.traces.registry",
);

export const PRIVATE_INPUT_NOTE = "[private, not stored]";
