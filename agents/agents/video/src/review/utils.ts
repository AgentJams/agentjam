import { objectFromText } from "@agentjam/lib-harness";
import type { LedgerFinding, LedgerRow, Span } from "../brief/types.js";
import type { SpokenWord } from "../guidance/types.js";
import { CLIP_NAME, CLIPS_DIR } from "../studio/constants.js";
import {
  CLIP_STRIP_PREFIX,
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
  type ReviewedClip,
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

/** What a strip's frames are taken from: the whole video, or a clip cut from a span of it. */
interface StripSource extends Span {
  clip: string | null;
}

const overlap = (span: Span, { start, end }: Span) =>
  Math.max(0, Math.min(span.end, end) - Math.max(span.start, start));

const toSourceSpan = (span: Span, { start, end }: Span): Span => ({
  start: rounded(Math.max(span.start, start) - start),
  end: rounded(Math.min(span.end, end) - start),
});

const constructOverview = ({ clip, start, end }: StripSource): Strip => ({
  name: clip === null ? OVERVIEW_STRIP : `${CLIP_STRIP_PREFIX}${clip}`,
  clip,
  span: whole(end - start),
  frames: OVERVIEW_FRAMES,
  rows: [],
});

const computeSpanName = ({ clip }: StripSource, { start, end }: Span) =>
  clip === null
    ? `${start}-${end}`
    : `${CLIP_STRIP_PREFIX}${clip}_${start}-${end}`;

const findSource = (
  row: LedgerRow,
  span: Span,
  shots: ReviewedShot[],
  sources: StripSource[],
) => {
  const carrying = shots.filter(({ id }) => row.shots.includes(id));

  const widest = sources.reduce((best, source) =>
    overlap(span, source) > overlap(span, best) ? source : best,
  );

  return (
    sources.find(
      ({ clip }) =>
        clip !== null && carrying.some((shot) => shot.clip === clip),
    ) ?? widest
  );
};

/**
 * Plans the sheets of frames a review looks at: an overview of everything delivered, and one for each
 * span that shows whether rows are met, shared by the rows with the same span. An edit delivered as
 * clips is judged from the clips alone: a row goes to the clip a shot carrying it is laid over, else
 * to the clip that shows most of its moment, else to the first clip.
 *
 * Postcondition: every row is in exactly one strip, and there are at most `MAX_STRIPS` strips beside
 * the overviews, which take the rows past that.
 *
 * @param rows The ledger rows to judge.
 * @param shots The shots in the finished video and its clips.
 * @param durationSeconds How long the finished video runs.
 * @param clips The clips delivered in place of the video, if any.
 * @return The strips, the overviews first: the video's, or each clip's.
 */
export const planStrips = (
  rows: LedgerRow[],
  shots: ReviewedShot[],
  durationSeconds: number,
  clips: ReviewedClip[] = [],
): Strip[] => {
  const sources: StripSource[] =
    clips.length > 0
      ? clips.map(({ name, start, end }) => ({ clip: name, start, end }))
      : [{ clip: null, start: 0, end: durationSeconds }];

  const overviews = sources.map(constructOverview);

  return rows.reduce<Strip[]>((strips, row) => {
    const evidence = evidenceSpan(row, shots, durationSeconds);
    const source = findSource(row, evidence, shots, sources);
    const overview = overviews[sources.indexOf(source)]!;
    const span = toSourceSpan(evidence, source);

    const own =
      span.end - span.start < MIN_SPAN_SECONDS ||
      (span.start === 0 && span.end === overview.span.end)
        ? overview.name
        : computeSpanName(source, span);

    const name =
      strips.some((strip) => strip.name === own) ||
      strips.length < MAX_STRIPS + overviews.length
        ? own
        : overview.name;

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

    return [
      ...strips,
      { name, clip: source.clip, span, frames, rows: [row.id] },
    ];
  }, overviews);
};

export const stripFile = ({ name }: Strip) => `${REVIEW_DIR}/${name}.jpg`;

const getStripVideo = ({ clip }: Strip) => {
  if (clip === null) return "final";

  if (!CLIP_NAME.test(clip)) {
    throw new Error(`The clip name "${clip}" isn't one clips.json allows`);
  }

  return `${CLIPS_DIR}/${clip}.mp4`;
};

export const stripsCommand = (strips: Strip[]) => {
  // INVARIANT: a strip's span is numbers the agent computed, and its name and video hold no text but a
  // clip name matching CLIP_NAME, so the command holds nothing from the requester or a model to escape.
  const jobs = strips.map(
    (strip) =>
      `'${getStripVideo(strip)} --from ${strip.span.start} --to ${strip.span.end} --frames ${strip.frames} --output ${stripFile(strip)}'`,
  );

  return `rm -rf ${REVIEW_DIR} && printf '%s\\n' ${jobs.join(" ")} | xargs -P ${STRIP_CONCURRENCY} -L 1 vid strip`;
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

const describeClip = ({
  name,
  start,
  end,
  width,
  height,
  durationSeconds,
  loudnessLufs,
  captionsFile,
}: ReviewedClip) =>
  `Clip ${name} shows ${start.toFixed(1)}-${end.toFixed(1)}s of the edited video: ` +
  `${durationSeconds.toFixed(1)} seconds at ${width}x${height}, ` +
  (loudnessLufs === null
    ? "whose loudness couldn't be measured, "
    : `at ${loudnessLufs.toFixed(1)} LUFS, `) +
  (captionsFile === null
    ? "with no captions file"
    : `with its captions file ${captionsFile}`);

/**
 * States what code measured of the finished video, for the directions frames can't show. An edit
 * delivered as clips is described by its clips, each with its span, size, loudness and captions, in
 * place of the video's own loudness and captions.
 *
 * @param video What was measured of the finished video and its clips.
 * @return One line per measurement.
 */
export const measurementLines = (video: ReviewedVideo) => {
  const cut = video.durationSeconds < video.sourceSeconds - 0.05;
  const clipped = video.clips.length > 0;

  const kept = video.keep
    .map(([start, end]) => `${start.toFixed(1)}-${end.toFixed(1)}`)
    .join(", ");

  return [
    ...(clipped
      ? [
          `The edit is delivered as ${video.clips.length} clips cut from one edited video, and only the clips are judged`,
        ]
      : []),
    `The ${clipped ? "edited video" : "video"} runs ${video.durationSeconds.toFixed(1)} seconds, and the footage the requester sent runs ${video.sourceSeconds.toFixed(1)}`,
    cut
      ? `It keeps these spans of that footage, in seconds, and drops the rest: ${kept}`
      : "Nothing was cut from the footage",
    ...(video.maxDurationSeconds === undefined
      ? []
      : [
          `The requester allows ${clipped ? "each clip" : "it"} at most ${video.maxDurationSeconds} seconds`,
        ]),
    ...(clipped
      ? video.clips.map(describeClip)
      : [
          video.loudnessLufs === null
            ? "Its loudness couldn't be measured"
            : `Its loudness is ${video.loudnessLufs.toFixed(1)} LUFS`,
          video.hasCaptionsFile
            ? "A captions file, captions.srt, is delivered with it"
            : "No captions file is delivered with it",
        ]),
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
