import type { FilmMetrics } from "../sandbox/types.js";
import { SPEAKING_WORDS_PER_SECOND } from "../script/constants.js";
import type { Beat, Scene, Script } from "../script/types.js";
import { scriptBeats } from "../script/utils.js";
import {
  LOUDNESS_TOLERANCE_LU,
  MANIMGL_NAMES,
  MAX_BEAT_SECONDS,
  MAX_ON_SCREEN_WORDS,
  MAX_TEXT_HEAVY_SHARE,
  MAX_TEXT_PHRASES_PER_BEAT,
  MIN_BEAT_SECONDS,
  MIN_CODE_FONT_SIZE,
  MIN_VISUALS_WORDS,
  NUMBER_WORDS,
  REPORTED_MAX_BLUE_PURPLE_SHARE,
  REPORTED_MIN_FAST_RATIO,
  SCALE_WORDS,
  STRONG_VISUAL_VERBS,
  TEXT_HEAVY_BEAT_WORDS,
  UNSEEDED_RANDOMNESS,
  WEAK_VISUAL_VERBS,
} from "./constants.js";

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

const letterWords = (text: string) => text.match(/\p{L}[\p{L}'’]*/gu) ?? [];

const isPhrase = (text: string) =>
  letterWords(text).filter((word) => word.length >= 2).length >= 2;

const textWordCount = (beat: Beat) =>
  beat.onScreenText.reduce(
    (count, text) => count + letterWords(text).length,
    0,
  );

const isTextHeavy = (beat: Beat) =>
  textWordCount(beat) >= TEXT_HEAVY_BEAT_WORDS;

const beatLabel = (scene: Scene, beatIndex: number) =>
  `Scene ${scene.number}, beat ${beatIndex + 1}`;

/**
 * Splits text into lowercase words, writing spoken numbers as digits, so "ninety degrees" and
 * "90 degrees" compare equal.
 *
 * @param text The text to normalize.
 * @return The normalized words, with each number as one word of digits.
 */
export const normalizeWords = (text: string) => {
  const tokens =
    text
      .toLowerCase()
      .replace(/%/g, " percent ")
      .replace(/(\d),(?=\d{3})/g, "$1")
      .match(/\d+(?:\.\d+)?|\p{L}+(?:['’]\p{L}+)*/gu) ?? [];

  const words: string[] = [];
  let total = 0;
  let current = 0;
  let decimals: string | undefined;
  let inNumber = false;

  const flush = () => {
    if (inNumber)
      words.push(`${total + current}${decimals ? `.${decimals}` : ""}`);

    total = 0;
    current = 0;
    decimals = undefined;
    inNumber = false;
  };

  for (const [index, token] of tokens.entries()) {
    const value = NUMBER_WORDS.get(token);
    const scale = SCALE_WORDS.get(token);
    const nextValue = NUMBER_WORDS.get(tokens[index + 1] ?? "");

    if (value !== undefined && value < 10 && decimals !== undefined) {
      decimals += String(value);
    } else if (value !== undefined) {
      if (decimals !== undefined) flush();

      const continues =
        inNumber && (current % 100 === 0 || (value < 10 && current % 10 === 0));

      if (inNumber && !continues) flush();

      current += value;
      inNumber = true;
    } else if (scale !== undefined && inNumber) {
      if (scale === 100) current *= scale;
      else [total, current] = [total + current * scale, 0];
    } else if (
      token === "point" &&
      inNumber &&
      nextValue !== undefined &&
      nextValue < 10
    ) {
      decimals = "";
    } else if (!(token === "and" && inNumber && nextValue !== undefined)) {
      flush();
      words.push(token);
    }
  }

  flush();

  return words;
};

const numbersIn = (text: string) =>
  new Set(
    normalizeWords(text)
      .filter((word) => /^\d/.test(word))
      .map(Number),
  );

export const wordErrorRate = (expected: string, heard: string) => {
  const reference = normalizeWords(expected);
  const hypothesis = normalizeWords(heard);

  if (reference.length === 0) return hypothesis.length === 0 ? 0 : 1;

  let previous = Array.from(
    { length: hypothesis.length + 1 },
    (_, index) => index,
  );

  for (const [row, referenceWord] of reference.entries()) {
    const next = [row + 1];

    for (const [column, hypothesisWord] of hypothesis.entries()) {
      next.push(
        Math.min(
          previous[column + 1]! + 1,
          next[column]! + 1,
          previous[column]! + (referenceWord === hypothesisWord ? 0 : 1),
        ),
      );
    }

    previous = next;
  }

  return previous[hypothesis.length]! / reference.length;
};

const beatIssues = (scene: Scene, beat: Beat, beatIndex: number) => {
  const label = beatLabel(scene, beatIndex);
  const issues: string[] = [];

  if (wordsOf(beat.visuals).length < MIN_VISUALS_WORDS) {
    issues.push(
      `${label}: its visuals are too vague to animate. Name the objects, where they are and how they move`,
    );
  } else if (
    WEAK_VISUAL_VERBS.test(beat.visuals) &&
    !STRONG_VISUAL_VERBS.test(beat.visuals)
  ) {
    issues.push(
      `${label}: its visuals only say things are shown or appear. Say how they move, e.g. drawn, ` +
        "grown, slid in, transformed or highlighted",
    );
  }

  const longText = beat.onScreenText.filter(
    (text) => wordsOf(text).length > MAX_ON_SCREEN_WORDS,
  );

  if (longText.length) {
    issues.push(
      `${label}: on-screen text must be at most ${MAX_ON_SCREEN_WORDS} words, but ` +
        `${longText.map((text) => `"${text}"`).join(", ")} is longer. Say it in the narration instead`,
    );
  }

  const spoken = numbersIn(beat.narration);

  const unspoken = [
    ...new Set(beat.onScreenText.flatMap((text) => [...numbersIn(text)])),
  ].filter((number) => !spoken.has(number));

  if (unspoken.length) {
    issues.push(
      `${label}: the screen shows ${unspoken.join(", ")}, which the narration never says. ` +
        "Say every number that's on screen",
    );
  }

  const phrases = beat.onScreenText.filter(isPhrase);

  if (phrases.length > MAX_TEXT_PHRASES_PER_BEAT) {
    issues.push(
      `${label}: it has ${phrases.length} pieces of text, but at most ${MAX_TEXT_PHRASES_PER_BEAT} ` +
        "levels of text, e.g. a heading and a caption, keep the screen readable",
    );
  }

  const seconds = wordsOf(beat.narration).length / SPEAKING_WORDS_PER_SECOND;

  if (seconds < MIN_BEAT_SECONDS || seconds > MAX_BEAT_SECONDS) {
    issues.push(
      `${label}: its narration takes about ${seconds.toFixed(1)}s to say, but a beat should take ` +
        `${MIN_BEAT_SECONDS} to ${MAX_BEAT_SECONDS}s. ` +
        (seconds < MIN_BEAT_SECONDS
          ? "Merge it with a neighbor"
          : "Split it into two beats"),
    );
  }

  return issues;
};

/**
 * Checks a script against rules that make a video easier to animate and to watch: concrete
 * visuals, short on-screen text, spoken numbers, few text-heavy beats, and beats of a watchable length.
 *
 * @param script The script to check.
 * @return A description of each problem, naming its scene and beat, or none when the script passes.
 */
export const scriptIssues = (script: Script) => {
  const beats = scriptBeats(script);
  const textHeavyBeats = beats.filter(isTextHeavy);

  const issues = script.scenes.flatMap((scene) =>
    scene.beats.flatMap((beat, beatIndex) =>
      beatIssues(scene, beat, beatIndex),
    ),
  );

  if (textHeavyBeats.length > beats.length * MAX_TEXT_HEAVY_SHARE) {
    issues.push(
      `${textHeavyBeats.length} of the ${beats.length} beats are mostly text. Keep text-heavy beats ` +
        `to ${Math.round(MAX_TEXT_HEAVY_SHARE * 100)}% of the video, and show ideas as shapes, graphs and motion instead`,
    );
  }

  const [first, last] = [beats[0], beats.at(-1)];

  if (first && isTextHeavy(first)) {
    issues.push(
      "The first beat is a text card. Open on a visual that hooks the viewer instead",
    );
  }

  if (last && last !== first && isTextHeavy(last)) {
    issues.push(
      "The last beat is a text card. End on a visual that sums up the idea instead",
    );
  }

  return issues;
};

const beatSections = (code: string) => {
  const headers = [...code.matchAll(/self\.beat\(\s*["']([^"']+)["']/g)];

  return headers.map((header, index) => ({
    beatId: header[1]!,
    body: code.slice(header.index, headers[index + 1]?.index ?? code.length),
  }));
};

/**
 * Checks a scene's Manim code for mistakes the render won't catch: ManimGL names, text too small to
 * read, randomness that changes between renders, and animations that can't fit their beat.
 *
 * @param code The scene's Python source.
 * @param clipDurations The narration length of each beat, in seconds.
 * @return A note for each problem, or none when the code passes.
 */
export const codeIssues = (
  code: string,
  clipDurations: Map<string, number>,
) => {
  const issues: string[] = [];

  const glNames = MANIMGL_NAMES.filter((name) =>
    new RegExp(`\\b${name}\\b`).test(code),
  );

  if (glNames.length) {
    issues.push(
      `The code uses ${glNames.join(", ")}, which ${glNames.length > 1 ? "are" : "is"} ManimGL, ` +
        "not Manim Community. Replace them with their Manim Community equivalents",
    );
  }

  const smallFonts = [...code.matchAll(/font_size\s*=\s*(\d+(?:\.\d+)?)/g)]
    .map((match) => Number(match[1]))
    .filter((size) => size < MIN_CODE_FONT_SIZE);

  if (smallFonts.length) {
    issues.push(
      `The code sets font_size to ${[...new Set(smallFonts)].join(", ")}, under the minimum of ` +
        `${MIN_CODE_FONT_SIZE}. Viewers can't read text that small`,
    );
  }

  if (UNSEEDED_RANDOMNESS.test(code)) {
    issues.push(
      "The code creates its own unseeded randomness, so each render looks different. Use the " +
        "random and numpy.random modules, which NarratedScene seeds",
    );
  }

  for (const { beatId, body } of beatSections(code)) {
    const duration = clipDurations.get(beatId);

    const longest = Math.max(
      0,
      ...[...body.matchAll(/run_time\s*=\s*(\d+(?:\.\d+)?)/g)].map((match) =>
        Number(match[1]),
      ),
    );

    if (duration !== undefined && longest > duration) {
      issues.push(
        `Beat ${beatId} has an animation with run_time=${longest}, longer than its ` +
          `${duration.toFixed(1)}s of narration. Derive run_time from duration instead`,
      );
    }
  }

  return issues;
};

export const filmIssues = (
  metrics: FilmMetrics,
  targetLufs: number,
  allowBluePurple: boolean,
) => {
  const issues: string[] = [];
  const { integratedLufs } = metrics.loudness;

  if (metrics.fastRatio < REPORTED_MIN_FAST_RATIO) {
    issues.push(
      `Only ${Math.round(metrics.fastRatio * 100)}% of the video is in quick motion, so it may feel slow`,
    );
  }

  if (
    !allowBluePurple &&
    metrics.bluePurpleShare > REPORTED_MAX_BLUE_PURPLE_SHARE
  ) {
    issues.push(
      `${Math.round(metrics.bluePurpleShare * 100)}% of the video is washed in blue and purple`,
    );
  }

  if (
    integratedLufs === null ||
    Math.abs(integratedLufs - targetLufs) > LOUDNESS_TOLERANCE_LU
  ) {
    issues.push(
      `The video's loudness is ${integratedLufs ?? "silent"} LUFS, off its ${targetLufs} LUFS target`,
    );
  }

  return issues;
};
