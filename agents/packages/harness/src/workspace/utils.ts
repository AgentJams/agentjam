import { SandboxError } from "e2b";
import {
  MAX_SHELL_OUTPUT_HEAD_CHARS,
  MAX_SHELL_OUTPUT_TAIL_CHARS,
} from "./constants.js";
import type { Workspace } from "./types.js";

export const shortened = (text: string) => {
  const output = text.trim();

  const dropped =
    output.length - MAX_SHELL_OUTPUT_HEAD_CHARS - MAX_SHELL_OUTPUT_TAIL_CHARS;

  return dropped <= 0
    ? output
    : `${output.slice(0, MAX_SHELL_OUTPUT_HEAD_CHARS)}\n[${dropped} characters left out]\n${output.slice(-MAX_SHELL_OUTPUT_TAIL_CHARS)}`;
};

export const runningSeconds = ({ runningSince }: Workspace) =>
  runningSince === undefined ? 0 : (Date.now() - runningSince) / 1000;

export const shellQuote = (value: string) =>
  `'${value.replaceAll("'", `'\\''`)}'`;

export const keptFile = (taskId: string) =>
  `kept-${encodeURIComponent(taskId)}`;

export const isNotFound = (error: unknown) =>
  error instanceof SandboxError && error.statusCode === 404;
