import { startClock } from "@agentjam/lib-harness";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LedgerRow } from "../src/brief/types.js";
import { reopenRows, toLedger } from "../src/brief/utils.js";
import { DEFAULT_MODEL } from "../src/model/constants.js";
import { MAX_STRIPS } from "../src/review/constants.js";
import { ReviewServices } from "../src/review/services.js";
import type { ReviewedClip, ReviewRequest } from "../src/review/types.js";
import {
  evidenceSpan,
  measurementLines,
  planStrips,
  stripsCommand,
  toReview,
  transcriptLines,
} from "../src/review/utils.js";
import type { Assembly } from "../src/studio/types.js";
import { changedShots, editBudget, footageOf } from "../src/studio/utils.js";
import { textStep } from "./fakes.js";
import {
  fakeTask,
  projectPath,
  promptText,
  reviewerModel,
  stubStudio,
  stubVid,
  STUDIO_BASE,
  STUDIO_BRIEF,
  studioContext,
} from "./studioFakes.js";

const ledger = () =>
  toLedger("Make it pop", STUDIO_BRIEF, footageOf(STUDIO_BASE));

const row = (changes: Partial<LedgerRow> = {}): LedgerRow => ({
  ...ledger().rows[0]!,
  ...changes,
});

const SHOTS = [
  { id: "stone-age", start: 3, end: 8, layer: "full", clip: null },
  { id: "labels", start: 9, end: 11.5, layer: "overlay", clip: null },
];

const CLIP_SHOTS = [
  ...SHOTS,
  { id: "hook", start: 2.5, end: 5, layer: "overlay", clip: "teaser" },
];

const CLIPS: ReviewedClip[] = [
  {
    name: "teaser",
    start: 2,
    end: 9,
    width: 608,
    height: 1080,
    durationSeconds: 7,
    loudnessLufs: -14,
    captionsFile: "clip-teaser.srt",
  },
  {
    name: "recap",
    start: 6,
    end: 12,
    width: 1920,
    height: 1080,
    durationSeconds: 6,
    loudnessLufs: null,
    captionsFile: null,
  },
];

const request = (
  rows: LedgerRow[] = [row({ shots: ["stone-age"] })],
  clips: ReviewedClip[] = [],
): ReviewRequest => ({
  rows,
  shots: clips.length > 0 ? CLIP_SHOTS : SHOTS,
  video: {
    durationSeconds: 12,
    sourceSeconds: 20,
    keep: [
      [0, 5],
      [13, 20],
    ],
    words: STUDIO_BASE.words,
    loudnessLufs: -14.1,
    hasCaptionsFile: true,
    addedAudio: ["media/bed.wav"],
    maxDurationSeconds: 15,
    tokens: ":root { --accent: #ee8148; }",
    clips,
  },
});

const assembly = (
  signatures: Record<string, string>,
  footage = "uncut",
): Assembly => ({
  shots: Object.entries(signatures).map(([id, signature]) => ({
    id,
    start: 0,
    end: 1,
    layer: "full",
    signature,
    clip: null,
  })),
  audio: [],
  footage,
  clips: [],
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("review evidence", () => {
  it("looks for a row across its shots, or around where it was placed, or across the whole video", () => {
    expect(
      evidenceSpan(row({ shots: ["stone-age", "labels"] }), SHOTS, 12),
    ).toEqual({ start: 3, end: 11.5 });

    expect(evidenceSpan(row(), SHOTS, 12)).toEqual({ start: 2.5, end: 9.3 });

    expect(
      evidenceSpan(row({ span: { start: 11, end: 11.8 } }), SHOTS, 12),
    ).toEqual({ start: 10.5, end: 12 });

    expect(evidenceSpan(row({ span: null }), SHOTS, 12)).toEqual({
      start: 0,
      end: 12,
    });

    expect(
      evidenceSpan(
        row({ anchor: { kind: "video", quote: null, start: null, end: null } }),
        SHOTS,
        12,
      ),
    ).toEqual({ start: 0, end: 12 });

    expect(
      evidenceSpan(
        row({ shots: ["removed"], span: { start: 40, end: 41 } }),
        SHOTS,
        12,
      ),
    ).toEqual({ start: 0, end: 12 });
  });

  it("plans one strip per span, shared by the rows it shows, beside an overview of the whole video", () => {
    const strips = planStrips(
      [
        row({ id: "d1", shots: ["stone-age"] }),
        row({ id: "d2", shots: ["stone-age"] }),
        row({ id: "d3", span: null }),
        row({ id: "d4", shots: ["stone-age", "labels"] }),
      ],
      SHOTS,
      30,
    );

    expect(strips).toEqual([
      {
        name: "overview",
        clip: null,
        span: { start: 0, end: 30 },
        frames: 12,
        rows: ["d3"],
      },
      {
        name: "3-8",
        clip: null,
        span: { start: 3, end: 8 },
        frames: 6,
        rows: ["d1", "d2"],
      },
      {
        name: "3-11.5",
        clip: null,
        span: { start: 3, end: 11.5 },
        frames: 6,
        rows: ["d4"],
      },
    ]);

    expect(stripsCommand(strips.slice(0, 2))).toBe(
      "rm -rf out/review && printf '%s\\n' 'final --from 0 --to 30 --frames 12 --output out/review/overview.jpg' " +
        "'final --from 3 --to 8 --frames 6 --output out/review/3-8.jpg' | xargs -P 6 -L 1 vid strip",
    );
  });

  it("plans strips of the clips alone when the edit is delivered as clips, each row in the clip that shows it", () => {
    const strips = planStrips(
      [
        row({ id: "d1", shots: ["hook"] }),
        row({ id: "d2", shots: ["labels"] }),
        row({ id: "d3", span: null }),
        row({ id: "d4", span: { start: 0, end: 0.4 } }),
        row({ id: "d5", shots: ["stone-age"] }),
      ],
      CLIP_SHOTS,
      12,
      CLIPS,
    );

    expect(strips).toEqual([
      {
        name: "clip-teaser",
        clip: "teaser",
        span: { start: 0, end: 7 },
        frames: 12,
        rows: ["d3", "d4"],
      },
      {
        name: "clip-recap",
        clip: "recap",
        span: { start: 0, end: 6 },
        frames: 12,
        rows: [],
      },
      {
        name: "clip-teaser_0.5-3",
        clip: "teaser",
        span: { start: 0.5, end: 3 },
        frames: 6,
        rows: ["d1"],
      },
      {
        name: "clip-recap_3-5.5",
        clip: "recap",
        span: { start: 3, end: 5.5 },
        frames: 6,
        rows: ["d2"],
      },
      {
        name: "clip-teaser_1-6",
        clip: "teaser",
        span: { start: 1, end: 6 },
        frames: 6,
        rows: ["d5"],
      },
    ]);

    expect(stripsCommand(strips.slice(0, 3))).toBe(
      "rm -rf out/review && printf '%s\\n' " +
        "'out/clips/teaser.mp4 --from 0 --to 7 --frames 12 --output out/review/clip-teaser.jpg' " +
        "'out/clips/recap.mp4 --from 0 --to 6 --frames 12 --output out/review/clip-recap.jpg' " +
        "'out/clips/teaser.mp4 --from 0.5 --to 3 --frames 6 --output out/review/clip-teaser_0.5-3.jpg' " +
        "| xargs -P 6 -L 1 vid strip",
    );
  });

  it("refuses to put a clip name that isn't safe in a path into the strips command", () => {
    const strip = {
      name: "clip-teaser",
      clip: "teaser.mp4; rm -rf /",
      span: { start: 0, end: 7 },
      frames: 12,
      rows: [],
    };

    expect(() => stripsCommand([strip])).toThrow(
      'The clip name "teaser.mp4; rm -rf /" isn\'t one clips.json allows',
    );
  });

  it("judges rows past the most strips it makes from the overview of their clip", () => {
    const rows = Array.from({ length: MAX_STRIPS + 2 }, (_, index) =>
      row({
        id: `d${index + 1}`,
        span: { start: 2 + index * 0.2, end: 2.6 + index * 0.2 },
      }),
    );

    const strips = planStrips(rows, CLIP_SHOTS, 12, CLIPS);

    expect(strips).toHaveLength(MAX_STRIPS + CLIPS.length);

    expect(strips.flatMap((strip) => strip.rows).toSorted()).toEqual(
      rows.map(({ id }) => id).toSorted(),
    );

    expect(strips[0]!.rows.length + strips[1]!.rows.length).toBe(2);
  });

  it("judges rows past the most strips it makes from the overview", () => {
    const rows = Array.from({ length: MAX_STRIPS + 3 }, (_, index) =>
      row({ id: `d${index + 1}`, span: { start: index, end: index + 1 } }),
    );

    const strips = planStrips(rows, [], 60);

    expect(strips).toHaveLength(MAX_STRIPS + 1);

    expect(strips[0]!.rows).toEqual([
      `d${MAX_STRIPS + 1}`,
      `d${MAX_STRIPS + 2}`,
      `d${MAX_STRIPS + 3}`,
    ]);

    expect(strips.flatMap((strip) => strip.rows).toSorted()).toEqual(
      rows.map(({ id }) => id).toSorted(),
    );
  });

  it("states what was measured and what is said", () => {
    expect(measurementLines(request().video)).toEqual([
      "The video runs 12.0 seconds, and the footage the requester sent runs 20.0",
      "It keeps these spans of that footage, in seconds, and drops the rest: 0.0-5.0, 13.0-20.0",
      "The requester allows it at most 15 seconds",
      "Its loudness is -14.1 LUFS",
      "A captions file, captions.srt, is delivered with it",
      "Sound was added over the footage: media/bed.wav",
    ]);

    expect(
      measurementLines({
        ...request().video,
        sourceSeconds: 12,
        loudnessLufs: null,
        hasCaptionsFile: false,
        addedAudio: [],
        maxDurationSeconds: undefined,
      }),
    ).toEqual([
      "The video runs 12.0 seconds, and the footage the requester sent runs 12.0",
      "Nothing was cut from the footage",
      "Its loudness couldn't be measured",
      "No captions file is delivered with it",
      "No sound was added over the footage",
    ]);

    expect(measurementLines(request([], CLIPS).video)).toEqual([
      "The edit is delivered as 2 clips cut from one edited video, and only the clips are judged",
      "The edited video runs 12.0 seconds, and the footage the requester sent runs 20.0",
      "It keeps these spans of that footage, in seconds, and drops the rest: 0.0-5.0, 13.0-20.0",
      "The requester allows each clip at most 15 seconds",
      "Clip teaser shows 2.0-9.0s of the edited video: 7.0 seconds at 608x1080, at -14.0 LUFS, with its captions file clip-teaser.srt",
      "Clip recap shows 6.0-12.0s of the edited video: 6.0 seconds at 1920x1080, whose loudness couldn't be measured, with no captions file",
      "Sound was added over the footage: media/bed.wav",
    ]);

    expect(transcriptLines(STUDIO_BASE.words)).toEqual([
      "0.0s: most editors are stuck in the stone age so we built something",
      "12.0s: new",
    ]);

    expect(transcriptLines([])).toEqual([]);
  });

  it("keeps what the reviewer saw as a row's evidence, with what is missing when it fails", () => {
    const review = toReview(
      {
        rows: [
          {
            id: "d1",
            seen: "All four words sit behind the head.",
            pass: true,
            note: "ignored",
          },
          {
            id: "d2",
            seen: "Two words at a time.",
            pass: false,
            note: "Hold all four.",
          },
          { id: "d9", seen: "", pass: true, note: "" },
        ],
        craft: [],
      },
      [row({ id: "d1" }), row({ id: "d2" })],
    );

    expect(review.findings).toEqual([
      { id: "d1", pass: true, note: "All four words sit behind the head." },
      { id: "d2", pass: false, note: "Two words at a time. Hold all four." },
    ]);
  });
});

describe("stale verdicts", () => {
  it("finds the shots that changed between two assemblies", () => {
    expect(changedShots(undefined, assembly({ a: "1" }))).toEqual([]);

    expect(
      changedShots(
        assembly({ a: "1", b: "1", c: "1" }),
        assembly({ a: "1", b: "2", d: "1" }),
      ),
    ).toEqual(["b", "c", "d"]);
  });

  it("reopens the rows a changed shot carries, and the rows no shot carries once anything changed", () => {
    const judged = {
      ...ledger(),
      rows: [
        row({ id: "d1", shots: ["a"], verdict: "pass", note: "Seen." }),
        row({ id: "d2", shots: ["b"], verdict: "fail", note: "Missing." }),
        row({ id: "d3", shots: [], verdict: "pass", note: "Seen." }),
      ],
    };

    expect(
      reopenRows(judged, [], false).rows.map(({ verdict }) => verdict),
    ).toEqual(["pass", "fail", "pass"]);

    expect(
      reopenRows(judged, ["b"], false).rows.map(({ verdict, note }) => [
        verdict,
        note,
      ]),
    ).toEqual([
      ["pass", "Seen."],
      ["open", null],
      ["open", null],
    ]);

    expect(
      reopenRows(judged, [], true).rows.map(({ verdict }) => verdict),
    ).toEqual(["open", "open", "open"]);
  });
});

const reviewEdit = (
  model: MockLanguageModelV4,
  studio = stubStudio(),
  rows?: LedgerRow[],
  clips?: ReviewedClip[],
) => {
  const { task } = fakeTask();

  stubVid(studio);

  return ReviewServices.review(
    request(rows, clips),
    studio.workspace,
    studioContext(task, { review: model }),
    startClock(editBudget(12), model, Date.now()),
  );
};

describe("ReviewServices", () => {
  it("shows the reviewer each direction in the requester's words before the frames of its moment", async () => {
    const model = reviewerModel();
    const studio = stubStudio();
    const result = await reviewEdit(model, studio);
    const [call] = model.doGenerateCalls;
    const user = call!.prompt.find(({ role }) => role === "user")!;

    const parts = Array.isArray(user.content)
      ? user.content.map((part) => part.type)
      : [];

    expect(result).toEqual({
      findings: [{ id: "d1", pass: true, note: "Frames of d1." }],
      craft: [],
    });

    expect(parts).toEqual(["text", "text", "file", "text", "file"]);

    expect(promptText(call!)).toContain(
      'd1: the requester wrote \\"(big text behind my head: STUCK IN THE STONE AGE)\\"',
    );

    expect(promptText(call!)).toContain(
      "It is met when: All four words sit behind the speaker's head at once",
    );

    expect(promptText(call!)).toContain(
      'Text that must be on screen, all of it in the same frame: \\"Stuck in the Stone Age\\"',
    );

    expect(promptText(call!)).toContain("Frames From 3.0s To 8.0s");
    expect(promptText(call!)).toContain("Its loudness is -14.1 LUFS");
    expect(promptText(call!)).toContain("--accent: #ee8148");
    expect(promptText(call!)).toContain("0.0s: most editors are stuck");
    expect(promptText(call!)).toContain("You did not make the edit");
    expect(studio.files.has(projectPath("out/review/3-8.jpg"))).toBe(true);
  });

  it("shows the reviewer frames of the clips, not of the video they were cut from", async () => {
    const model = reviewerModel();
    const studio = stubStudio();

    await reviewEdit(model, studio, [row({ shots: ["hook"] })], CLIPS);

    const prompt = promptText(model.doGenerateCalls[0]!);

    expect(prompt).toContain("Frames Of Clip teaser From 0.5s To 3.0s");
    expect(prompt).toContain("It shows the whole clip, for the craft notes.");
    expect(prompt).toContain("The edit is delivered as 2 clips");
    expect(prompt).not.toContain("It shows the whole video");

    expect(
      studio.files.has(projectPath("out/review/clip-teaser_0.5-3.jpg")),
    ).toBe(true);

    expect(studio.files.has(projectPath("out/review/overview.jpg"))).toBe(
      false,
    );
  });

  it("asks again for a review that leaves a direction out, and gives up after two drafts", async () => {
    const partial = textStep(JSON.stringify({ rows: [], craft: [] }));

    const whole = textStep(
      JSON.stringify({
        rows: [
          { id: "d1", seen: "A title.", pass: false, note: "It is in front." },
        ],
        craft: [],
      }),
    );

    const model = new MockLanguageModelV4({
      modelId: DEFAULT_MODEL,
      doGenerate: [partial, whole],
    });

    expect(await reviewEdit(model)).toEqual({
      findings: [{ id: "d1", pass: false, note: "A title. It is in front." }],
      craft: [],
    });

    expect(promptText(model.doGenerateCalls[1]!)).toContain(
      "The review has no verdict for d1",
    );

    await expect(
      reviewEdit(
        new MockLanguageModelV4({
          modelId: DEFAULT_MODEL,
          doGenerate: [partial, textStep("not json")],
        }),
      ),
    ).rejects.toThrow(
      "The review couldn't be read after 2 drafts: Reply with only the review",
    );
  });

  it("fails when no frames of the video can be read", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();
    const model = reviewerModel();

    await expect(
      ReviewServices.review(
        request(),
        studio.workspace,
        studioContext(task, { review: model }),
        startClock(editBudget(12), model, Date.now()),
      ),
    ).rejects.toThrow("No frames of the finished video could be read");

    expect(model.doGenerateCalls).toHaveLength(0);
  });
});
