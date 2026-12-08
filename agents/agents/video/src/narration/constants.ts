export const SPEECH_PROVIDERS = ["cartesia", "elevenlabs"] as const;
export const WAV_HEADER_BYTES = 44;
export const DEFAULT_SPEECH_PROVIDER = "cartesia";

export const NARRATION_SAMPLE_RATE = 24_000;
export const NARRATION_BYTES_PER_SAMPLE = 2;
export const NARRATION_CONCURRENCY = 4;

export const CARTESIA_TTS_URL = "https://api.cartesia.ai/tts/bytes";
export const CARTESIA_API_VERSION = "2026-08-14";
export const CARTESIA_DEFAULT_MODEL_ID = "sonic-3.6";
export const CARTESIA_DEFAULT_VOICE_ID = "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4";
export const CARTESIA_COST_CENTS_PER_THOUSAND_CHARACTERS = 4.5;

export const ELEVENLABS_TTS_URL = "https://api.elevenlabs.io/v1/text-to-speech";
export const ELEVENLABS_DEFAULT_MODEL_ID = "eleven_multilingual_v2";
export const ELEVENLABS_DEFAULT_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb";
export const ELEVENLABS_COST_CENTS_PER_THOUSAND_CHARACTERS = 8;
