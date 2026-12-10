import { posix } from "node:path";
import { sizeText } from "../uploads/utils.js";
import {
  DEFAULT_OUTPUT_LIMITS,
  DEFAULT_OUTPUT_TYPE,
  LIST_FORMAT,
  MAX_OUTPUT_NAME_LENGTH,
  OUTPUT_FILE_TYPES,
  TEXT_OUTPUT_TYPES,
} from "./constants.js";
import type {
  OutputFile,
  OutputLimits,
  OutputOptions,
  Outputs,
} from "./types.js";

export const outputType = (name: string) =>
  OUTPUT_FILE_TYPES[posix.extname(name).slice(1).toLowerCase()] ??
  DEFAULT_OUTPUT_TYPE;

export const isTextOutput = (name: string) => {
  const type = outputType(name);

  return type.startsWith("text/") || TEXT_OUTPUT_TYPES.has(type);
};

export const outputProblem = (
  { name, bytes }: OutputFile,
  delivered: number,
  room: number,
  { files, fileBytes, totalBytes }: OutputLimits,
) => {
  if (delivered >= files) return `Only the first ${files} files are delivered.`;

  if (name.length > MAX_OUTPUT_NAME_LENGTH)
    return `Its path is longer than ${MAX_OUTPUT_NAME_LENGTH} characters.`;

  if (bytes === 0) return "It is empty.";

  if (bytes > Math.min(fileBytes, room)) {
    return (
      `It is larger than the ${sizeText(Math.min(fileBytes, room))} there was room for: files may be ` +
      `${sizeText(fileBytes)} each and ${sizeText(totalBytes)} together.`
    );
  }

  return undefined;
};

export const outputsGuide = (
  outputs: string,
  { limits = DEFAULT_OUTPUT_LIMITS, redact }: OutputOptions = {},
) => {
  const { files, fileBytes, totalBytes } = limits;

  const guide =
    `Anything you write to ${outputs}/ is delivered to the requester as it is, beside what this task delivers ` +
    "anyway, so put a file there when the requester would want to keep it, such as a chart, a table, a script or " +
    `a recording. Put only finished files there: up to ${files}, at most ${sizeText(fileBytes)} each and ` +
    `${sizeText(totalBytes)} together, taken in name order.`;

  return redact === undefined
    ? guide
    : `${guide} Only text files, such as Markdown, CSV, JSON, HTML or SVG, are delivered, since each is checked ` +
        "for secrets first.";
};

export const outputsUpdate = ({ delivered, skipped }: Outputs) => {
  const files = delivered.map(
    ({ name, bytes }) => `${name} (${sizeText(bytes)})`,
  );

  const sentences = [
    ...(files.length > 0
      ? [`Delivered ${LIST_FORMAT.format(files)} from the outputs directory.`]
      : []),
    ...skipped.map(({ name, problem }) => `Didn't deliver ${name}: ${problem}`),
  ];

  return sentences.length === 0 ? undefined : sentences.join(" ");
};
