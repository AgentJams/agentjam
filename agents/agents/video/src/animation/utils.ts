import {
  MAX_OVERLAP_SHARE,
  MAX_STILL_SECONDS,
  MIN_BLANK_RUN_SECONDS,
  MIN_OFF_FRAME_SAMPLES,
  MIN_OVERLAP_SAMPLES,
  MIN_RENDERED_FONT_SIZE,
  MIN_TEXT_CONTRAST,
  MIN_TEXT_HEIGHT_UNITS,
  MIN_VISIBLE_SHARE,
  SCENE_EDGE_SECONDS,
} from "../quality/constants.js";
import type {
  BeatTiming,
  LayoutAudit,
  LayoutItem,
  SceneMetrics,
  SheetFrame,
} from "../sandbox/types.js";
import type { Scene } from "../script/types.js";
import {
  FRAME_OFFSET_SECONDS,
  MIN_ISSUE_SECONDS,
  OVERRUN_TOLERANCE_SECONDS,
} from "./constants.js";
import type { LayoutOccurrence } from "./types.js";

export const beatOrderProblem = (scene: Scene, timeline: BeatTiming[]) => {
  const expected = scene.beats.map(({ id }) => id);
  const played = timeline.map(({ beatId }) => beatId);

  if (expected.join() === played.join()) return undefined;

  return (
    `The scene must play the beats ${expected.join(", ")} once each, in that order, ` +
    `but it played ${played.join(", ") || "none"}`
  );
};

export const overrunNotes = (
  timeline: BeatTiming[],
  clipDurations: Map<string, number>,
) =>
  timeline.flatMap(({ beatId, startSeconds, endSeconds }) => {
    const overrun =
      endSeconds - startSeconds - (clipDurations.get(beatId) ?? 0);

    return overrun > OVERRUN_TOLERANCE_SECONDS
      ? [
          `Beat ${beatId} ran ${overrun.toFixed(1)}s past its narration, which leaves that ` +
            "long a silence. Shorten its animations' run_time",
        ]
      : [];
  });

export const contactFrames = (timeline: BeatTiming[]): SheetFrame[] =>
  timeline.flatMap(({ beatId, startSeconds, endSeconds }) => [
    { seconds: (startSeconds + endSeconds) / 2, label: `${beatId} middle` },
    {
      seconds: Math.max(startSeconds, endSeconds - FRAME_OFFSET_SECONDS),
      label: `${beatId} end`,
    },
  ]);

const area = ([left, bottom, right, top]: LayoutItem["box"]) =>
  Math.max(0, right - left) * Math.max(0, top - bottom);

const intersection = (
  [leftA, bottomA, rightA, topA]: LayoutItem["box"],
  [leftB, bottomB, rightB, topB]: LayoutItem["box"],
): LayoutItem["box"] => [
  Math.max(leftA, leftB),
  Math.max(bottomA, bottomB),
  Math.min(rightA, rightB),
  Math.min(topA, topB),
];

const isTooSmall = ({ box: [, bottom, , top], fontSize }: LayoutItem) =>
  fontSize !== null
    ? fontSize < MIN_RENDERED_FONT_SIZE
    : top - bottom < MIN_TEXT_HEIGHT_UNITS;

const record = (
  occurrences: Map<string, LayoutOccurrence>,
  key: string,
  seconds: number,
  share: number,
) => {
  const occurrence = occurrences.get(key);

  occurrences.set(key, {
    samples: (occurrence?.samples ?? 0) + 1,
    firstSeconds: occurrence?.firstSeconds ?? seconds,
    lastSeconds: seconds,
    worstShare: Math.max(occurrence?.worstShare ?? 0, share),
  });
};

const persists = (
  { samples, firstSeconds, lastSeconds }: LayoutOccurrence,
  minSamples: number,
) => samples >= minSamples || lastSeconds - firstSeconds >= MIN_ISSUE_SECONDS;

const during = ({ firstSeconds, lastSeconds }: LayoutOccurrence) =>
  `from ${firstSeconds.toFixed(1)}s to ${lastSeconds.toFixed(1)}s`;

/**
 * Finds text that a render drew partly outside the frame, on top of other text, or too small to
 * read, from the boxes `NarratedScene` sampled while the scene played.
 *
 * @param audit Where each piece of text was drawn, sampled every quarter second and at every animation's start and end.
 * @return A note for each problem that lasted long enough for a viewer to notice.
 */
export const layoutNotes = ({
  frameWidth,
  frameHeight,
  samples,
}: LayoutAudit) => {
  const frame: LayoutItem["box"] = [
    -frameWidth / 2,
    -frameHeight / 2,
    frameWidth / 2,
    frameHeight / 2,
  ];

  const offFrame = new Map<string, LayoutOccurrence>();
  const overlaps = new Map<string, LayoutOccurrence>();
  const small = new Map<string, LayoutOccurrence>();

  for (const { seconds, items } of samples) {
    for (const [index, item] of items.entries()) {
      const itemArea = area(item.box);

      const hiddenShare = itemArea
        ? 1 - area(intersection(item.box, frame)) / itemArea
        : 0;

      if (hiddenShare > 1 - MIN_VISIBLE_SHARE)
        record(offFrame, item.text, seconds, hiddenShare);

      if (isTooSmall(item))
        record(small, item.text, seconds, item.fontSize ?? 0);

      for (const other of items.slice(index + 1)) {
        const smallerArea = Math.min(itemArea, area(other.box));

        const share = smallerArea
          ? area(intersection(item.box, other.box)) / smallerArea
          : 0;

        if (share > MAX_OVERLAP_SHARE) {
          record(
            overlaps,
            JSON.stringify([item.text, other.text].toSorted()),
            seconds,
            share,
          );
        }
      }
    }
  }

  return [
    ...[...offFrame]
      .filter(([, occurrence]) => persists(occurrence, MIN_OFF_FRAME_SAMPLES))
      .map(
        ([text, occurrence]) =>
          `"${text}" is ${Math.round(occurrence.worstShare * 100)}% outside the frame ` +
          `${during(occurrence)}. Keep it inside the frame with a margin`,
      ),
    ...[...overlaps]
      .filter(([, occurrence]) => persists(occurrence, MIN_OVERLAP_SAMPLES))
      .map(([pair, occurrence]) => {
        const [first, second] = JSON.parse(pair) as [string, string];

        return (
          `"${first}" and "${second}" overlap by up to ${Math.round(occurrence.worstShare * 100)}% ` +
          `${during(occurrence)}. Move one of them, or remove the first before showing the second`
        );
      }),
    ...[...small]
      .filter(([, occurrence]) => persists(occurrence, MIN_OVERLAP_SAMPLES))
      .map(
        ([text, occurrence]) =>
          `"${text}" is too small to read ${during(occurrence)}. Draw text at a font_size of at ` +
          `least ${MIN_RENDERED_FONT_SIZE} after any scaling`,
      ),
  ];
};

/**
 * Describes a rendered scene's pixel measurements that a viewer would notice: blank stretches,
 * long freezes, objects popping in or out, and text with too little contrast to read.
 *
 * @param metrics The scene's measurements.
 * @return A note for each problem.
 */
export const metricNotes = ({
  durationSeconds,
  blankRuns,
  longestStillSeconds,
  jumpSeconds,
  contrast,
}: SceneMetrics) => {
  const notes = blankRuns
    .filter(([start, end]) => end - start >= MIN_BLANK_RUN_SECONDS)
    .map(
      ([start, end]) =>
        `The screen is blank from ${start.toFixed(1)}s to ${end.toFixed(1)}s while the narration ` +
        "plays. Keep something on screen until the scene's last moment",
    );

  if (longestStillSeconds > MAX_STILL_SECONDS) {
    notes.push(
      `Nothing moves for ${longestStillSeconds.toFixed(1)}s at a stretch. Add motion tied to the ` +
        "narration, such as highlighting, indicating or transforming what it mentions",
    );
  }

  const jumps = jumpSeconds.filter(
    (seconds) =>
      seconds > SCENE_EDGE_SECONDS &&
      seconds < durationSeconds - SCENE_EDGE_SECONDS,
  );

  if (jumps.length) {
    notes.push(
      `The picture changes abruptly at ${jumps.map((seconds) => `${seconds.toFixed(1)}s`).join(", ")}, ` +
        "as if objects popped in or out. Animate them in and out with FadeIn, Create or FadeOut instead",
    );
  }

  const contrastByText = Map.groupBy(contrast, ({ text }) => text);

  for (const [text, readings] of contrastByText) {
    const lowest = Math.min(...readings.map((reading) => reading.contrast));

    const lowReadings = readings.filter(
      (reading) => reading.contrast < MIN_TEXT_CONTRAST,
    );

    if (lowReadings.length * 2 >= readings.length && lowReadings.length > 0) {
      notes.push(
        `"${text}" has a contrast of ${lowest.toFixed(1)}:1 with what's behind it, under the ` +
          `${MIN_TEXT_CONTRAST}:1 a viewer needs to read it. Change its color or what's behind it`,
      );
    }
  }

  return notes;
};
