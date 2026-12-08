import { expect } from "vitest";
import { constructMemoryFile, defaultMaxBufferedBytes } from "../src/files.js";
import type { RemoteFile } from "../src/index.js";

export const chart = new File(
  [new Uint8Array([137, 80, 78, 71])],
  "chart.png",
  { type: "image/png" },
);

export const chartBase64 = "iVBORw==";

export const report = new File(["%PDF-1.7"], "q3.pdf", {
  type: "application/pdf",
});

export const reportBase64 = "JVBERi0xLjc=";

export const notes = new File(["a,b\n1,2"], "notes.csv", { type: "text/csv" });

export const archive = new File(["zip"], "logs.zip", {
  type: "application/zip",
});

export const receiveFile = (file: File, id = file.name): RemoteFile =>
  constructMemoryFile(
    { id, name: file.name, ...(file.type ? { mimeType: file.type } : {}) },
    file,
    { maxBufferedBytes: defaultMaxBufferedBytes },
  );

/** Matches a task's text followed by the line listing its files, whose ids the relay assigns. */
export const matchTaskFiles = (text: string, files: File[]) => {
  const entries = files.map(
    ({ name }) =>
      `\\{"fileId":"[^"]+","name":"${name.replaceAll(".", "\\.")}"\\}`,
  );

  return expect.stringMatching(
    new RegExp(
      `^${text}\\n\\nThe task's files, which you can attach: \\[${entries.join(",")}\\]$`,
    ),
  );
};
