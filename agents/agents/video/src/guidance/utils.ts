import type { Attachment } from "@agentjam/sdk";
import {
  MAX_GUIDANCE_FILES,
  MAX_GUIDANCE_PDF_BYTES,
  MAX_GUIDANCE_TEXT_BYTES,
  MAX_TAKES_PER_PHRASE,
  MIN_TAKE_SCORE,
  PDF_EXTENSION,
  PDF_MIME_TYPE,
  TEXT_GUIDANCE_EXTENSION,
  TEXT_GUIDANCE_MIME_TYPES,
} from "./constants.js";
import type { PhraseTake, ScoredWindow, Spoken } from "./types.js";

export const isPdf = ({ name, mimeType = "" }: Attachment) =>
  mimeType === PDF_MIME_TYPE || PDF_EXTENSION.test(name);

const isText = ({ name, mimeType = "" }: Attachment) =>
  TEXT_GUIDANCE_MIME_TYPES.includes(mimeType) ||
  TEXT_GUIDANCE_EXTENSION.test(name);

export const guidanceFiles = (attachments: Attachment[]) =>
  attachments
    .filter(
      (file) =>
        (isText(file) && (file.size ?? 0) <= MAX_GUIDANCE_TEXT_BYTES) ||
        (isPdf(file) && (file.size ?? 0) <= MAX_GUIDANCE_PDF_BYTES),
    )
    .slice(0, MAX_GUIDANCE_FILES);

const normalizedWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean);

const commonLengths = (line: string[], window: string[]) => {
  const table = [Array<number>(line.length + 1).fill(0)];

  window.forEach((word, row) => {
    const previous = table[row]!;
    const lengths = [0];

    line.forEach((lineWord, column) => {
      lengths.push(
        lineWord === word
          ? previous[column]! + 1
          : Math.max(previous[column + 1]!, lengths[column]!),
      );
    });

    table.push(lengths);
  });

  return table;
};

const matchedWords = (line: string[], window: string[]) => {
  const table = commonLengths(line, window);
  const matched: number[] = [];
  let row = window.length;
  let column = line.length;

  while (row > 0 && column > 0) {
    if (window[row - 1] === line[column - 1]) {
      matched.push(row - 1);
      row -= 1;
      column -= 1;
    } else if (table[row - 1]![column]! >= table[row]![column - 1]!) {
      row -= 1;
    } else {
      column -= 1;
    }
  }

  return matched;
};

const scoredWindow = (
  line: string[],
  heard: string[],
  start: number,
): ScoredWindow => {
  const matched = matchedWords(line, heard.slice(start, start + line.length));

  return {
    start,
    score: matched.length / line.length,
    first: start + Math.min(...matched),
    last: start + Math.max(...matched),
  };
};

const separateWindows = (windows: ScoredWindow[], length: number) =>
  windows.reduce<ScoredWindow[]>(
    (picked, window) =>
      picked.every(({ start }) => Math.abs(start - window.start) >= length / 2)
        ? [...picked, window]
        : picked,
    [],
  );

const lineTakes = (
  line: string[],
  heard: string[],
  { words }: Spoken,
): PhraseTake[] => {
  const windows = Array.from(
    { length: Math.max(heard.length - line.length + 1, 0) },
    (_, start) => scoredWindow(line, heard, start),
  );

  const best = windows
    .filter(({ score }) => score >= MIN_TAKE_SCORE)
    .toSorted((a, b) => b.score - a.score);

  return separateWindows(best, line.length)
    .slice(0, MAX_TAKES_PER_PHRASE)
    .toSorted((a, b) => a.start - b.start)
    .map(({ first, last, score }) => ({
      start: words[first]!.start,
      end: words[last]!.end,
      score,
    }));
};

const heardWords = ({ words }: Spoken) =>
  words.map(({ word }) => normalizedWords(word).join(""));

export const phraseTakes = (phrase: string, spoken: Spoken): PhraseTake[] => {
  const line = normalizedWords(phrase);

  return line.length === 0 ? [] : lineTakes(line, heardWords(spoken), spoken);
};
