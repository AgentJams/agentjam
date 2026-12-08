import { describe, expect, it } from "vitest";
import {
  MAX_GUIDANCE_FILES,
  MAX_GUIDANCE_TEXT_BYTES,
} from "../src/guidance/constants.js";
import type { Spoken } from "../src/guidance/types.js";
import { guidanceFiles, phraseTakes } from "../src/guidance/utils.js";
import { remoteFile } from "./fakes.js";

const spoken = (text: string): Spoken => ({
  words: text
    .split(" ")
    .map((word, index) => ({ word, start: index, end: index + 0.8 })),
});

describe("guidance files", () => {
  it("keeps text, Markdown and PDF documents, and leaves the video, images and project files", () => {
    const files = [
      remoteFile("launch.mp4", "video/mp4"),
      remoteFile("logo.png", "image/png"),
      remoteFile("project.json", "application/json"),
      remoteFile("brief.pdf", "application/pdf"),
      remoteFile("script.md", ""),
      remoteFile("notes.txt", "text/plain"),
    ];

    expect(guidanceFiles(files).map(({ name }) => name)).toEqual([
      "brief.pdf",
      "script.md",
      "notes.txt",
    ]);
  });

  it(`keeps at most ${MAX_GUIDANCE_FILES} documents, skipping ones too big to read`, () => {
    const files = [
      remoteFile(
        "huge.txt",
        "text/plain",
        "x".repeat(MAX_GUIDANCE_TEXT_BYTES + 1),
      ),
      ...["a", "b", "c", "d"].map((name) =>
        remoteFile(`${name}.txt`, "text/plain"),
      ),
    ];

    expect(guidanceFiles(files).map(({ name }) => name)).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
  });
});

describe("phrase takes", () => {
  it("finds every take of a phrase, with the times of its first and last words", () => {
    const takes = phraseTakes(
      "Welcome to the launch of our editor.",
      spoken(
        "Welcome to the launch of our um welcome to the launch of our editor",
      ),
    );

    expect(takes).toEqual([
      { start: 0, end: 5.8, score: 6 / 7 },
      { start: 7, end: 13.8, score: 1 },
    ]);
  });

  it("finds a short phrase only where all of it is said, and nothing for a phrase that isn't said", () => {
    const heard = spoken("Welcome to the launch of our editor");

    expect(phraseTakes("our editor", heard)).toEqual([
      { start: 5, end: 6.8, score: 1 },
    ]);

    expect(phraseTakes("our studio", heard)).toEqual([]);
    expect(phraseTakes("End on the product shot please", heard)).toEqual([]);
    expect(phraseTakes("...", heard)).toEqual([]);
  });
});
