import type { SPEECH_PROVIDERS } from "./constants.js";

export type SpeechProviderName = (typeof SPEECH_PROVIDERS)[number];

export interface SpeechRequest {
  text: string;
  previousText?: string | undefined;
  nextText?: string | undefined;
  signal: AbortSignal;
}

export interface SpokenLine {
  id: string;
  text: string;
  previousText?: string | undefined;
  nextText?: string | undefined;
}

export interface SpeechProvider {
  name: SpeechProviderName;
  costCentsPerThousandCharacters: number;
  isConfigured: () => boolean;
  voiceId: () => string;
  // INVARIANT: resolves with 16-bit little-endian mono PCM at NARRATION_SAMPLE_RATE.
  synthesize: (request: SpeechRequest) => Promise<Uint8Array>;
}

export interface Voice {
  provider: SpeechProviderName;
  voiceId: string;
}

export interface NarrationClip {
  beatId: string;
  file: string;
  durationSeconds: number;
  wav: Uint8Array;
}
