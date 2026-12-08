import { objectFromText } from "@agentjam/lib-harness";
import type { LedgerFinding, LedgerRow, Span } from "../brief/types.js";
import type { SpokenWord } from "../guidance/types.js";
import {
  LONG_SPAN_SECONDS,
  MAX_STRIPS,
  MAX_TRANSCRIPT_LINES,
  OVERVIEW_FRAMES,
  OVERVIEW_STRIP,
  REVIEW_DIR,
  ROW_STRIP_FRAMES,
  SPAN_LEAD_SECONDS,
  SPAN_TAIL_SECONDS,
  STRIP_CONCURRENCY,
  TRANSCRIPT_LINE_WORDS,
} from "./constants.js";
import {
  reviewSchema,
  type Review,
  type ReviewDraft,
  type ReviewedShot,
  type ReviewedVideo,
  type Strip,
} from "./types.js";

const MIN_SPAN_SECONDS = 0.5;

const rounded = (seconds: number) => Math.round(seconds * 100) / 100;

const whole = (durationSeconds: number): Span => ({
  start: 0,
  end: rounded(durationSeconds),
});

export const evidenceSpan = (
  row: LedgerRow,
  shots: ReviewedShot[],
  durationSeconds: number,
): Span => {
  const carrying = shots.filter(({ id }) => row.shots.includes(id));
  const placed = row.anchor.kind === "video" ? null : row.span;

  const wanted =
    carrying.length > 0
      ? {
          start: Math.min(...carrying.map(({ start }) => start)),
          end: Math.max(...carrying.map(({ end }) => end)),
        }
      : placed && {
          start: placed.start - SPAN_LEAD_SECONDS,
          end: placed.end + SPAN_TAIL_SECONDS,
        };

  if (!wanted) return whole(durationSeconds);

  const span = {
    start: rounded(Math.max(0, wanted.start)),
    end: rounded(Math.min(durationSeconds, wanted.end)),
  };

  return span.end - span.start < MIN_SPAN_SECONDS
    ? whole(durationSeconds)
    : span;
};

/**
 * Plans the sheets of frames a review looks at: one across the whole video, and one for each span
 * that shows whether rows are met, shared by the rows with the same span.
 *
 * Postcondition: every row is in exactly one strip, and there are at most `MAX_STRIPS` strips beside
 * the overview, which takes the rows past that.
 *
 * @param rows The ledger rows to judge.
 * @param shots The shots in the finished video.
 * @param durationSeconds How long the finished video runs.
 * @return The strips, the overview first.
 */
export const planStrips = (
  rows: LedgerRow[],
  shots: ReviewedShot[],
  durationSeconds: number,
): Strip[] => {
  const overview: Strip = {
    name: OVERVIEW_STRIP,
    span: whole(durationSeconds),
    frames: OVERVIEW_FRAMES,
    rows: [],
  };

  return rows.reduce<Strip[]>(
    (strips, row) => {
      const span = evidenceSpan(row, shots, durationSeconds);

      const own =
        span.start === 0 && span.end === overview.span.end
          ? OVERVIEW_STRIP
          : `${span.start}-${span.end}`;

      const name =
        strips.some((strip) => strip.name === own) ||
        strips.length <= MAX_STRIPS
          ? own
          : OVERVIEW_STRIP;

      if (strips.some((strip) => strip.name === name)) {
        return strips.map((strip) =>
          strip.name === name
            ? { ...strip, rows: [...strip.rows, row.id] }
            : strip,
        );
      }

      const frames =
        span.end - span.start > LONG_SPAN_SECONDS
          ? OVERVIEW_FRAMES
          : ROW_STRIP_FRAMES;

      return [...strips, { name, span, frames, rows: [row.id] }];
    },
    [overview],
  );
};

export const stripFile = ({ name }: Strip) => `${REVIEW_DIR}/${name}.jpg`;

export const stripsCommand = (strips: Strip[]) => {
  // INVARIANT: a strip's name and span are numbers the agent computed, so the command holds no text
  // from the requester or a model.
  const jobs = strips.map(
    (strip) =>
      `'--from ${strip.span.start} --to ${strip.span.end} --frames ${strip.frames} --output ${stripFile(strip)}'`,
  );

  return `rm -rf ${REVIEW_DIR} && printf '%s\\n' ${jobs.join(" ")} | xargs -P ${STRIP_CONCURRENCY} -L 1 vid strip final`;
};

export const transcriptLines = (words: SpokenWord[]) =>
  Array.from(
    { length: Math.ceil(words.length / TRANSCRIPT_LINE_WORDS) },
    (_, index) =>
      words.slice(
        index * TRANSCRIPT_LINE_WORDS,
        (index + 1) * TRANSCRIPT_LINE_WORDS,
      ),
  )
    .slice(0, MAX_TRANSCRIPT_LINES)
    .map(
      (line) =>
        `${line[0]!.start.toFixed(1)}s: ${line.map(({ word }) => word).join(" ")}`,
    );

export const measurementLines = (video: ReviewedVideo) => {
  const cut = video.durationSeconds < video.sourceSeconds - 0.05;

  const kept = video.keep
    .map(([start, end]) => `${start.toFixed(1)}-${end.toFixed(1)}`)
    .join(", ");

  return [
    `The video runs ${video.durationSeconds.toFixed(1)} seconds, and the footage the requester sent runs ${video.sourceSeconds.toFixed(1)}`,
    cut
      ? `It keeps these spans of that footage, in seconds, and drops the rest: ${kept}`
      : "Nothing was cut from the footage",
    ...(video.maxDurationSeconds === undefined
      ? []
      : [
          `The requester allows it at most ${video.maxDurationSeconds} seconds`,
        ]),
    video.loudnessLufs === null
      ? "Its loudness couldn't be measured"
      : `Its loudness is ${video.loudnessLufs.toFixed(1)} LUFS`,
    video.hasCaptionsFile
      ? "A captions file, captions.srt, is delivered with it"
      : "No captions file is delivered with it",
    video.addedAudio.length > 0
      ? `Sound was added over the footage: ${video.addedAudio.join(", ")}`
      : "No sound was added over the footage",
  ];
};

export const rowLine = ({
  id,
  words,
  check,
  texts,
  together,
  anchor,
  span,
}: LedgerRow) =>
  [
    `${id}: the requester wrote "${words}"`,
    `It is met when: ${check}`,
    ...(texts.length > 0
      ? [
          `Text that must be on screen${together ? ", all of it in the same frame" : ""}: ${texts.map((text) => `"${text}"`).join(", ")}`,
        ]
      : []),
    ...(anchor.kind === "phrase" && anchor.quote
      ? [
          `It belongs where the speaker says "${anchor.quote}"${span ? `, from ${span.start.toFixed(1)}s to ${span.end.toFixed(1)}s` : ""}`,
        ]
      : []),
  ].join(". ");

export const reviewFromText = (text: string) =>
  objectFromText(reviewSchema, text, "review");

export const missingVerdicts = (
  { rows: judged }: ReviewDraft,
  rows: LedgerRow[],
) =>
  rows
    .filter(({ id }) => !judged.some((verdict) => verdict.id === id))
    .map(({ id }) => `The review has no verdict for ${id}`);

export const toReview = (
  { rows: judged, craft }: ReviewDraft,
  rows: LedgerRow[],
): Review => ({
  findings: judged
    .filter(({ id }) => rows.some((row) => row.id === id))
    .map(({ id, seen, pass, note }): LedgerFinding => ({
      id,
      pass,
      note: [seen.trim(), pass ? "" : note.trim()].filter(Boolean).join(" "),
    })),
  craft,
});
