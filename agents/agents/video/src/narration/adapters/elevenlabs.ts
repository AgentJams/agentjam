import {
  ELEVENLABS_COST_CENTS_PER_THOUSAND_CHARACTERS,
  ELEVENLABS_DEFAULT_MODEL_ID,
  ELEVENLABS_DEFAULT_VOICE_ID,
  ELEVENLABS_TTS_URL,
  NARRATION_SAMPLE_RATE,
} from "../constants.js";
import type { SpeechProvider } from "../types.js";
import { readAudio } from "../utils.js";

export const elevenLabs: SpeechProvider = {
  name: "elevenlabs",
  costCentsPerThousandCharacters: ELEVENLABS_COST_CENTS_PER_THOUSAND_CHARACTERS,
  isConfigured: () => Boolean(process.env.ELEVENLABS_API_KEY),
  voiceId: () => process.env.ELEVENLABS_VOICE_ID || ELEVENLABS_DEFAULT_VOICE_ID,
  synthesize: async ({ text, previousText, nextText, signal }) => {
    const url = new URL(`${ELEVENLABS_TTS_URL}/${elevenLabs.voiceId()}`);
    url.searchParams.set("output_format", `pcm_${NARRATION_SAMPLE_RATE}`);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": process.env.ELEVENLABS_API_KEY ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        text,
        model_id:
          process.env.ELEVENLABS_MODEL_ID || ELEVENLABS_DEFAULT_MODEL_ID,
        previous_text: previousText,
        next_text: nextText,
      }),
      signal,
    });

    return readAudio(response, "ElevenLabs");
  },
};
