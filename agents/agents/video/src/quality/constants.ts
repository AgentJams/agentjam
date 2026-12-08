export const MAX_SCRIPT_REVISIONS = 2;
export const MAX_REVIEW_ROUNDS = 1;

export const MIN_VISUALS_WORDS = 5;

export const WEAK_VISUAL_VERBS =
  /\b(shows?|shown|showing|appears?|appearing|displays?|displayed|displaying|presents?|presented|visible)\b/i;

export const STRONG_VISUAL_VERBS =
  /\b(draws?|drawn|drawing|grows?|growing|moves?|moving|slides?|sliding|transforms?|transforming|morphs?|rotates?|rotating|spins?|traces?|tracing|highlights?|highlighting|fades?|fading|writes?|writing|shifts?|shifting|scales?|scaling|splits?|splitting|merges?|fills?|filling|flips?|zooms?|plots?|plotting|connects?|expands?|shrinks?|swaps?|arranges?|pulses?|flashes?|sweeps?|unfolds?|stretches?|bends?|lifts?|labeled|labeling|sorts?|builds?|lights? up|indicates?|underlines?|travels?|bounces?|wiggles?|replaces?|turns? into|becomes?)\b/i;

export const MAX_ON_SCREEN_WORDS = 6;
export const MAX_TEXT_PHRASES_PER_BEAT = 2;
export const TEXT_HEAVY_BEAT_WORDS = 6;
export const MAX_TEXT_HEAVY_SHARE = 0.3;
export const MIN_BEAT_SECONDS = 2;
export const MAX_BEAT_SECONDS = 8;

export const MAX_NARRATION_WER = 0.15;

export const MIN_CODE_FONT_SIZE = 28;

export const UNSEEDED_RANDOMNESS =
  /\b(default_rng\(\s*\)|random\.Random\(\s*\)|RandomState\(\s*\)|time\.time\(\)|secrets\.|uuid4\(\))/;

export const MIN_RENDERED_FONT_SIZE = 24;
export const MIN_TEXT_HEIGHT_UNITS = 0.163;
export const MIN_VISIBLE_SHARE = 0.97;
export const MIN_OFF_FRAME_SAMPLES = 3;
export const MAX_OVERLAP_SHARE = 0.3;
export const MIN_OVERLAP_SAMPLES = 2;

export const MIN_BLANK_RUN_SECONDS = 0.3;
export const MAX_STILL_SECONDS = 6;
export const MIN_TEXT_CONTRAST = 3;
export const SCENE_EDGE_SECONDS = 0.5;

export const REPORTED_MIN_FAST_RATIO = 0.05;
export const REPORTED_MAX_BLUE_PURPLE_SHARE = 0.4;
export const LOUDNESS_TOLERANCE_LU = 1;

export const NUMBER_WORDS = new Map([
  ["zero", 0],
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
  ["thirteen", 13],
  ["fourteen", 14],
  ["fifteen", 15],
  ["sixteen", 16],
  ["seventeen", 17],
  ["eighteen", 18],
  ["nineteen", 19],
  ["twenty", 20],
  ["thirty", 30],
  ["forty", 40],
  ["fifty", 50],
  ["sixty", 60],
  ["seventy", 70],
  ["eighty", 80],
  ["ninety", 90],
]);

export const SCALE_WORDS = new Map([
  ["hundred", 100],
  ["thousand", 1_000],
  ["million", 1_000_000],
  ["billion", 1_000_000_000],
]);

export const MANIMGL_NAMES = [
  "ShowCreation",
  "TextMobject",
  "TexMobject",
  "TexText",
  "GraphScene",
  "CONFIG",
  "FadeInFromDown",
  "ShowCreationThenDestruction",
  "OldTex",
];
