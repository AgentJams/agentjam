import type { LedgerRow } from "../brief/types.js";
import { expectations } from "../brief/utils.js";
import type { Shot } from "./types.js";

export const shotFile = (id: string, file: string) => `shots/${id}/${file}`;

export const shotLogFile = (id: string) => `log/shot-${id}.json`;

export const shellQuoted = (text: string) =>
  `'${text.replaceAll("'", "'\\''")}'`;

export const checkCommand = (id: string, rows: LedgerRow[]) =>
  [
    "vid",
    "check",
    id,
    ...rows
      .flatMap(expectations)
      .map((expectation) => `--expect ${shellQuoted(expectation)}`),
  ].join(" ");

export const renderCommand = (id: string) => `vid render ${id}`;

export const layerNote = ({ layer }: Shot) =>
  layer === "full"
    ? "full: the page holds the footage and replaces this span of the video, so it can put things behind the speaker"
    : "overlay: the page is rendered transparent and laid over the video, so it can't put anything behind the speaker";

export const errorLines = (output: string) =>
  output.split("\n").filter((line) => line.startsWith("error:"));
