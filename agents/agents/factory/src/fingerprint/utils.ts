import { createHash } from "node:crypto";
import {
  CONTENT_HASH,
  DIGITS,
  FINGERPRINT_LENGTH,
  FINGERPRINT_VERSION,
  FRAME_PATTERNS,
  FUNCTION_ALIAS,
  LEAD_LINES,
  LIBRARY_FILE,
  LIBRARY_FUNCTION,
  LINE_BREAK,
  MAX_FINGERPRINT_FRAMES,
  TRAIL_LINES,
  TYPE_NAME,
  TYPE_PREFIX,
} from "./constants.js";
import type { StackFingerprint, StackFrame } from "./types.js";

const fileName = (path: string) =>
  (path.replaceAll("\\", "/").split("?")[0]!.split("/").at(-1) ?? "").replace(
    CONTENT_HASH,
    "",
  );

const functionName = (name: string) =>
  name ? name.trim().replace(FUNCTION_ALIAS, "").replace(DIGITS, "<n>") : "?";

const parseFrame = (line: string): StackFrame | undefined => {
  for (const [kind, pattern] of FRAME_PATTERNS) {
    const groups = pattern.exec(line)?.groups;

    if (groups === undefined) {
      continue;
    }

    const file = (groups.file ?? "").replaceAll("\\", "/");
    const name = groups.fn ?? "";

    return {
      kind,
      frame: `${functionName(name)} (${fileName(file)})`,
      library:
        Boolean(groups.library) ||
        LIBRARY_FILE.test(file) ||
        LIBRARY_FUNCTION.test(name),
    };
  }

  return undefined;
};

const errorType = (lines: string[]) =>
  lines
    .map((line) =>
      line.replace(TYPE_PREFIX, "").split(": ")[0]!.replace(/:+$/, ""),
    )
    .find((head) => TYPE_NAME.test(head)) ?? "";

const digest = (parts: string[]) =>
  createHash("sha256")
    .update(parts.join("\n"), "utf8")
    .digest("hex")
    .slice(0, FINGERPRINT_LENGTH);

/**
 * Fingerprints the stack trace in a text, such as an error tracker's event or a bug report someone
 * pasted a trace into. The hash covers the error's type and the functions and files of its frames
 * nearest the throw, leaving out what changes between two occurrences of one bug: line numbers, the
 * directories a release is unpacked in, content hashes in file names, and the frames of libraries.
 *
 * INVARIANT: the hash is the one `obs fingerprint` prints for the same text.
 *
 * @param text The text holding the trace.
 * @return The hash with what it covers, or undefined when the text holds no stack frame, since two
 * reports can't be told to be one bug from their wording alone.
 */
export const stackFingerprint = (
  text: string | undefined,
): StackFingerprint | undefined => {
  const lines = (text ?? "")
    .split(LINE_BREAK)
    .map((line) => line.trim())
    .filter(Boolean);

  const framed = lines.flatMap((line, index) =>
    parseFrame(line) ? [index] : [],
  );

  const [first] = framed;
  const last = framed.at(-1);

  if (first === undefined || last === undefined) {
    return undefined;
  }

  // INVARIANT: a language puts the error's type on the line before its first frame or within two
  // lines of its last, so whatever else surrounds the trace, such as an email, is left out.
  const trace = lines.slice(
    Math.max(first - LEAD_LINES, 0),
    last + TRAIL_LINES + 1,
  );

  const parsed = trace.map((line) => ({ line, frame: parseFrame(line) }));
  const frames = parsed.flatMap(({ frame }) => (frame ? [frame] : []));
  const others = parsed.flatMap(({ line, frame }) => (frame ? [] : [line]));

  if (frames[0]?.kind === "python") {
    frames.reverse();
    others.reverse();
  }

  const own = frames.filter(({ library }) => !library);

  const kept = (own.length > 0 ? own : frames)
    .slice(0, MAX_FINGERPRINT_FRAMES)
    .map(({ frame }) => frame);

  const type = errorType(others);

  return {
    fingerprint: digest([FINGERPRINT_VERSION, "stack", type, ...kept]),
    type,
    frames: kept,
  };
};

export const fingerprintFields = (text: string | undefined) => {
  const stack = stackFingerprint(text);

  // INVARIANT: an incident keeps the error's type beside the hash, since the hash can't be searched
  // for in logs and the type can.
  return stack === undefined
    ? {}
    : { fingerprint: stack.fingerprint, errorType: stack.type || undefined };
};
