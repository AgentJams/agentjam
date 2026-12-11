import { computeTokenCostCents, MODEL_COSTS } from "@agentjam/lib-costs";
import { REPO_DIRECTORY } from "../sandbox/constants.js";
import {
  COMMAND_TOKEN_PATTERN,
  ENVIRONMENT_ASSIGNMENT_PATTERN,
  JOB_SKILLS,
  MAX_NAMED_EDITS,
  MAX_UPDATE_LENGTH,
  NAMED_COMMAND_UPDATES,
  PULL_REQUEST_DESCRIPTIONS_DIRECTORY,
  PULL_REQUESTS_FILE_PATH,
  SEARCH_VALUE_FLAGS,
  STDIN_SCRIPT_PATTERN,
  TEST_COMMAND_PATTERN,
  TEST_COMMAND_PROGRESS,
  TRACKED_EVENT_TYPES,
} from "./constants.js";
import type {
  GateOptions,
  ManifestRules,
  PiEvent,
  PiJob,
  PiMessage,
  PiUsage,
  SupportedModel,
  ToolActivity,
  ToolProgress,
} from "./types.js";

const truncate = (text: string) =>
  text.length > MAX_UPDATE_LENGTH
    ? `${text.slice(0, MAX_UPDATE_LENGTH - 1)}…`
    : text;

/**
 * Splits pi's JSONL stdout into records, which end only at LF since JSON strings can hold other
 * line separators.
 */
export class JsonlSplitter {
  private buffer = "";

  public push(chunk: string): string[] {
    const lines = (this.buffer + chunk).split("\n");

    this.buffer = lines.pop() ?? "";

    return lines
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.length > 0);
  }
}

export const parsePiEvent = (line: string): PiEvent | undefined => {
  try {
    const record = JSON.parse(line);

    return TRACKED_EVENT_TYPES.has(record?.type) ? record : undefined;
  } catch {
    return undefined;
  }
};

export const tracedPiEvent = (event: PiEvent): PiEvent =>
  // WARNING: a turn's end repeats its message and tool results, which message_end and
  // tool_execution_end already traced, so only the boundary is kept.
  event.type === "turn_end" ? { type: event.type } : event;

const stringify = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");

const acting = ({ working, done }: ToolProgress): ToolActivity => ({
  working: truncate(working),
  done: truncate(done),
  browsing: false,
});

const browsing = ({ working, done }: ToolProgress): ToolActivity => ({
  working: truncate(working),
  done: truncate(done),
  browsing: true,
});

export const relativePath = (path: string) =>
  path.startsWith(`${REPO_DIRECTORY}/`)
    ? path.slice(REPO_DIRECTORY.length + 1)
    : path;

/**
 * Describes a pi tool call for the requester, both while it runs and once it has returned.
 *
 * @param toolName The tool pi called.
 * @param args The call's arguments.
 * @return The call's activity, or nothing for a command too opaque to describe, such as a heredoc.
 */
export const describeToolCall = (
  toolName: string,
  args: Record<string, unknown> = {},
): ToolActivity | undefined => {
  const path = relativePath(stringify(args.path ?? "."));

  switch (toolName) {
    case "bash":
      return describeCommand(stringify(args.command ?? ""));

    case "read":
      return browsing({ working: `Reading ${path}`, done: `Read ${path}` });

    case "grep":
    case "find": {
      const pattern = stringify(args.pattern ?? "");

      return browsing({
        working: `Searching for ${pattern}`,
        done: `Searched for ${pattern}`,
      });
    }

    case "ls":
      return browsing({ working: `Listing ${path}`, done: `Listed ${path}` });

    case "edit":
    case "write":
      return acting({ working: `Editing ${path}`, done: `Edited ${path}` });

    default:
      return acting({
        working: `Using ${toolName}`,
        done: `Used ${toolName}`,
      });
  }
};

const splitCommand = (line: string) => {
  const segments: string[][] = [[]];

  for (const [, doubleQuoted, singleQuoted, operator, word] of line.matchAll(
    COMMAND_TOKEN_PATTERN,
  )) {
    if (operator) {
      segments.push([]);
    } else {
      segments.at(-1)?.push(doubleQuoted ?? singleQuoted ?? word ?? "");
    }
  }

  return segments;
};

const stripCommandPrefixes = (tokens: string[]) => {
  let start = 0;

  while (start < tokens.length) {
    const token = tokens[start] ?? "";

    if (ENVIRONMENT_ASSIGNMENT_PATTERN.test(token) || token === "env") {
      start += 1;
    } else if (token === "timeout") {
      start += 2;
    } else {
      break;
    }
  }

  return tokens.slice(start);
};

const describeCommand = (command: string): ToolActivity | undefined => {
  const [firstLine = ""] = command.trim().split("\n");

  if (firstLine.includes("<<")) return undefined;

  const segments = splitCommand(firstLine)
    .map(stripCommandPrefixes)
    .filter((tokens) => tokens.length > 0 && tokens[0] !== "cd");

  const leading = segments[0]?.join(" ");

  if (!leading || STDIN_SCRIPT_PATTERN.test(leading)) return undefined;

  return (
    segments.map(describeSegment).find((activity) => activity !== undefined) ??
    acting({ working: `Running ${leading}`, done: `Ran ${leading}` })
  );
};

const describeSegment = (tokens: string[]): ToolActivity | undefined => {
  const [program = "", subcommand = "", ...rest] = tokens;
  const operands = tokens.slice(1).filter((token) => !token.startsWith("-"));

  const named = TEST_COMMAND_PATTERN.test(tokens.join(" "))
    ? TEST_COMMAND_PROGRESS
    : NAMED_COMMAND_UPDATES[program]?.[subcommand];

  if (named) return acting(named);

  switch (program) {
    case "cat":
    case "head":
    case "tail":
    case "nl":
    case "sed": {
      const file = operands.filter((token) => !/^\d+$/.test(token)).at(-1);
      const reads = program !== "sed" || tokens.includes("-n");

      if (!reads || !file) return undefined;

      const path = relativePath(file);

      return browsing({ working: `Reading ${path}`, done: `Read ${path}` });
    }

    case "grep":
    case "rg": {
      const pattern = findSearchPattern([subcommand, ...rest]);

      if (!pattern) return undefined;

      return browsing({
        working: `Searching for ${pattern}`,
        done: `Searched for ${pattern}`,
      });
    }

    case "ls":
    case "find":
    case "tree": {
      const path = relativePath(operands[0] ?? ".");

      return browsing({ working: `Listing ${path}`, done: `Listed ${path}` });
    }

    default:
      return undefined;
  }
};

const findSearchPattern = (tokens: string[]) => {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? "";

    if (token === "-e") return tokens[index + 1];

    if (SEARCH_VALUE_FLAGS.has(token)) {
      index += 1;
    } else if (!token.startsWith("-")) {
      return token;
    }
  }

  return undefined;
};

export const describeEdits = (paths: string[]) => {
  const named = paths.slice(0, MAX_NAMED_EDITS).join(", ");
  const unnamed = paths.length - MAX_NAMED_EDITS;

  return truncate(
    unnamed > 0 ? `Edited ${named} and ${unnamed} more` : `Edited ${named}`,
  );
};

export const describeHeartbeat = (activity: string, elapsedMs: number) =>
  `Still ${activity.charAt(0).toLowerCase()}${activity.slice(1)} (${Math.round(elapsedMs / 60_000)} min)`;

export const sessionId = (text: string) =>
  // INVARIANT: a session id holds only letters, digits, dots and hyphens and starts and ends with
  // a letter or digit, which is what pi accepts, is safe unquoted in a shell, and has no
  // underscore, the character that ends the timestamp in a session file's name.
  text
    .replace(/[^A-Za-z0-9.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "") || "task";

export const piSkills = (job: PiJob) => JOB_SKILLS[job];

export const constructManifestRules = (
  branch: string,
  maxPullRequests: number,
): ManifestRules | undefined =>
  maxPullRequests > 1
    ? {
        file: PULL_REQUESTS_FILE_PATH,
        branchPrefix: `${branch}-`,
        descriptionsDirectory: PULL_REQUEST_DESCRIPTIONS_DIRECTORY,
        maxPullRequests,
      }
    : undefined;

export const reduceGateBudget = (
  gate: GateOptions,
  usedMs: number,
  spentCents: number,
): GateOptions => ({
  ...gate,
  targetMs: Math.max(0, gate.targetMs - usedMs),
  ceilingMs: Math.max(0, gate.ceilingMs - usedMs),
  maxCents: Math.max(0, gate.maxCents - spentCents),
});

export const computePiCostCents = (model: SupportedModel, usage: PiUsage) => {
  const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;

  if (!MODEL_COSTS.has(model) || input === undefined || output === undefined) {
    return usage.cost.total * 100;
  }

  return computeTokenCostCents(model, {
    inputTokens: input + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
  });
};

export const messageText = ({ content }: PiMessage) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .flatMap(({ type, text }) => (type === "text" && text ? [text] : []))
        .join("\n");

export const escapeAngleBrackets = (text: string) =>
  text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
