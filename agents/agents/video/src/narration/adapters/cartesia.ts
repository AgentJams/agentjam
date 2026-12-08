import {
  CARTESIA_API_VERSION,
  CARTESIA_COST_CENTS_PER_THOUSAND_CHARACTERS,
  CARTESIA_DEFAULT_MODEL_ID,
  CARTESIA_DEFAULT_VOICE_ID,
  CARTESIA_TTS_URL,
  NARRATION_SAMPLE_RATE,
} from "../constants.js";
import type { SpeechProvider } from "../types.js";
import { readAudio } from "../utils.js";

export const cartesia: SpeechProvider = {
  name: "cartesia",
  costCentsPerThousandCharacters: CARTESIA_COST_CENTS_PER_THOUSAND_CHARACTERS,
  isConfigured: () => Boolean(process.env.CARTESIA_API_KEY),
  voiceId: () => process.env.CARTESIA_VOICE_ID || CARTESIA_DEFAULT_VOICE_ID,
  synthesize: async ({ text, signal }) => {
    const response = await fetch(CARTESIA_TTS_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.CARTESIA_API_KEY}`,
        "cartesia-version": CARTESIA_API_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model_id: process.env.CARTESIA_MODEL_ID || CARTESIA_DEFAULT_MODEL_ID,
        transcript: text,
        voice: cartesia.voiceId(),
        language: "en",
        output_format: {
          container: "raw",
          encoding: "pcm_s16le",
          sample_rate: NARRATION_SAMPLE_RATE,
        },
      }),
      signal,
    });

    return readAudio(response, "Cartesia");
  },
};
