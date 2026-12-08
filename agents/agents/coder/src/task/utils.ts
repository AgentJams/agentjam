import type { ListedFile } from "../sandbox/types.js";
import {
  FALLBACK_FILE_NAME,
  MAX_RECORDING_BYTES,
  MAX_RECORDING_MEBIBYTES,
  MAX_RECORDINGS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_MEBIBYTES,
  MAX_SCREENSHOTS,
  PNG_SIGNATURE,
  WEBM_FLAW,
  WEBM_SIGNATURE,
} from "./constants.js";

export const fileSlug = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "") || FALLBACK_FILE_NAME;

export const isPng = (bytes: Uint8Array) =>
  PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);

export const screenshotFlaw = ({ bytes }: ListedFile, taken: number) => {
  if (bytes > MAX_SCREENSHOT_BYTES) {
    return `it is larger than ${MAX_SCREENSHOT_MEBIBYTES} MiB`;
  }

  if (taken >= MAX_SCREENSHOTS) {
    return `a task delivers at most ${MAX_SCREENSHOTS} screenshots`;
  }

  return undefined;
};

export const recordingFlaw = ({ bytes }: ListedFile, taken: number) => {
  if (bytes > MAX_RECORDING_BYTES) {
    return `it is larger than ${MAX_RECORDING_MEBIBYTES} MiB`;
  }

  if (bytes < WEBM_SIGNATURE.length) {
    return WEBM_FLAW;
  }

  if (taken >= MAX_RECORDINGS) {
    return `a task delivers at most ${MAX_RECORDINGS} recordings`;
  }

  return undefined;
};

const isWebm = (bytes: Uint8Array) =>
  WEBM_SIGNATURE.every((byte, index) => bytes[index] === byte);

async function* replay(first: Uint8Array, rest: AsyncIterator<Uint8Array>) {
  yield first;
  yield* { [Symbol.asyncIterator]: () => rest };
}

export const openWebm = async (chunks: AsyncIterable<Uint8Array>) => {
  // WARNING: a stream that fails once handed to `task.deliver` fails the whole task, so a
  // recording is checked by its first chunk before it's delivered.
  const iterator = chunks[Symbol.asyncIterator]();
  const head = await iterator.next().catch(() => undefined);

  if (head === undefined || head.done === true) return undefined;

  if (!isWebm(head.value)) {
    await iterator.return?.();

    return undefined;
  }

  return replay(head.value, iterator);
};
