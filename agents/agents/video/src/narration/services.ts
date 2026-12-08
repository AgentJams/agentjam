import type { BilledTask } from "@agentjam/lib-harness";
import { mapWithConcurrency } from "@agentjam/lib-utils";
import type { Script } from "../script/types.js";
import { scriptBeats } from "../script/utils.js";
import { cartesia } from "./adapters/cartesia.js";
import { elevenLabs } from "./adapters/elevenlabs.js";
import { DEFAULT_SPEECH_PROVIDER, NARRATION_CONCURRENCY } from "./constants.js";
import type {
  NarrationClip,
  SpeechProvider,
  SpokenLine,
  Voice,
} from "./types.js";
import { pcmDurationSeconds, toWav } from "./utils.js";

const PROVIDERS: SpeechProvider[] = [cartesia, elevenLabs];

class Services {
  public provider() {
    const name = process.env.SPEECH_PROVIDER || DEFAULT_SPEECH_PROVIDER;

    return PROVIDERS.find((provider) => provider.name === name);
  }

  public isConfigured() {
    return this.provider()?.isConfigured() ?? false;
  }

  public voice(): Voice {
    const provider = this.provider();

    if (!provider) throw new Error("No text-to-speech provider is configured");

    return { provider: provider.name, voiceId: provider.voiceId() };
  }

  public narrate(
    script: Script,
    task: BilledTask,
    signal: AbortSignal,
    beatIds?: Set<string>,
  ): Promise<NarrationClip[]> {
    const beats = scriptBeats(script);

    const lines = beats
      .map(({ id, narration }, index) => ({
        id,
        text: narration,
        previousText: beats[index - 1]?.narration,
        nextText: beats[index + 1]?.narration,
      }))
      .filter(({ id }) => !beatIds || beatIds.has(id));

    return this.speak(lines, task, signal);
  }

  public async speak(
    lines: SpokenLine[],
    task: BilledTask,
    signal: AbortSignal,
  ): Promise<NarrationClip[]> {
    const provider = this.provider();

    if (!provider?.isConfigured()) {
      throw new Error("No text-to-speech provider is configured");
    }

    return mapWithConcurrency(
      lines,
      NARRATION_CONCURRENCY,
      async ({ id, text, previousText, nextText }) => {
        const pcm = await provider.synthesize({
          text,
          previousText,
          nextText,
          signal,
        });

        task.incrementCost(
          (text.length * provider.costCentsPerThousandCharacters) / 1000,
        );

        return {
          beatId: id,
          // WARNING: every line's id must be safe to use as a file name.
          file: `${id}.wav`,
          durationSeconds: pcmDurationSeconds(pcm),
          wav: toWav(pcm),
        };
      },
    );
  }
}

export const NarrationServices = new Services();
