import {
  NARRATION_BYTES_PER_SAMPLE,
  NARRATION_SAMPLE_RATE,
  WAV_HEADER_BYTES,
} from "./constants.js";

export const pcmDurationSeconds = (pcm: Uint8Array) =>
  pcm.byteLength / (NARRATION_SAMPLE_RATE * NARRATION_BYTES_PER_SAMPLE);

export const wavPcm = (wav: Uint8Array) => {
  const bytes = Buffer.from(wav);

  const isNarration =
    bytes.byteLength >= WAV_HEADER_BYTES &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WAVE" &&
    bytes.readUInt16LE(22) === 1 &&
    bytes.readUInt32LE(24) === NARRATION_SAMPLE_RATE &&
    bytes.readUInt16LE(34) === NARRATION_BYTES_PER_SAMPLE * 8;

  return isNarration
    ? new Uint8Array(bytes.subarray(WAV_HEADER_BYTES))
    : undefined;
};

export const toWav = (pcm: Uint8Array) => {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  const byteRate = NARRATION_SAMPLE_RATE * NARRATION_BYTES_PER_SAMPLE;

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(NARRATION_SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(NARRATION_BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(NARRATION_BYTES_PER_SAMPLE * 8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);

  return new Uint8Array(Buffer.concat([header, pcm]));
};

export const readAudio = async (response: Response, provider: string) => {
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);

    throw new Error(
      `${provider} speech failed with ${response.status}: ${detail}`,
    );
  }

  return new Uint8Array(await response.arrayBuffer());
};
