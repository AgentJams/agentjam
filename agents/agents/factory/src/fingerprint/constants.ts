import type { FrameKind } from "./types.js";

// INVARIANT: everything in this file and in utils.ts matches template/obs/fingerprint.py line for
// line, so the factory and `obs fingerprint` give one stack trace one hash, and
// tests/fingerprint.test.ts runs both over the same traces. Change them together, with the version.
export const FINGERPRINT_VERSION = "v1";

export const MAX_FINGERPRINT_FRAMES = 8;

export const FINGERPRINT_LENGTH = 16;

export const LEAD_LINES = 1;

export const TRAIL_LINES = 2;

export const FRAME_PATTERNS: [FrameKind, RegExp][] = [
  ["python", /^File "(?<file>[^"]+)", line [0-9]+(?:, in (?<fn>.+))?$/],
  ["dotnet", /^at (?<fn>[^()]+)\([^()]*\) in (?<file>.+):line [0-9]+$/],
  [
    "call",
    /^at (?:async )?(?:new )?(?<fn>[^()]+?) ?\((?<file>[^()]*?)(?::[0-9]+){0,2}\)(?<library> \[library\])?$/,
  ],
  ["bare", /^at (?:async )?(?<file>[^ ()]+?)(?::[0-9]+){1,2}$/],
  ["ruby", /^(?:from )?(?<file>[^ :]+\.rb):[0-9]+:in [`'](?<fn>[^']+)'$/],
  ["php", /^#[0-9]+ (?<file>[^()]+)\([0-9]+\): (?<fn>[^()]+)/],
  ["go", /^(?<file>[^ ]+\.go):[0-9]+(?: \+0x[0-9a-f]+)?$/],
];

export const LIBRARY_FILE =
  /(?:^|\/)(?:node_modules|site-packages|dist-packages|vendor|gems)\/|^node:|^internal\/|^<frozen /;

export const LIBRARY_FUNCTION =
  /^(?:java|javax|jdk|sun|kotlin|kotlinx|scala|System|Microsoft)\./;

export const CONTENT_HASH = /[._-][0-9a-fA-F]{8,}(?=\.)/g;

export const FUNCTION_ALIAS = / \[as [^\]]+\]$/;

export const DIGITS = /[0-9]+/g;

export const TYPE_PREFIX =
  /^(?:Exception in thread "[^"]*" |Caused by: |Uncaught |Unhandled exception\. |Fatal error: )+/;

export const TYPE_NAME = /^[A-Za-z_$][A-Za-z0-9_.$]*$/;

export const LINE_BREAK = /\r?\n/;
