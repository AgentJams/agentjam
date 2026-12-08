export type GuidanceDocument =
  | { kind: "text"; name: string; text: string }
  | { kind: "pdf"; name: string; data: Uint8Array };

export interface SpokenWord {
  word: string;
  start: number;
  end: number;
}

/** Footage as it was transcribed: its words, each with when it is said. */
export interface Spoken {
  words: SpokenWord[];
}

/** One place a phrase is said, scored by the share of the phrase's words said there in order. */
export interface PhraseTake {
  start: number;
  end: number;
  score: number;
}

export interface ScoredWindow {
  start: number;
  score: number;
  first: number;
  last: number;
}
