import { Buffer } from "node:buffer";
import type { ArtifactOptions, Content, ContentSource } from "./content.js";
import { LabeledContent } from "./content.js";
import { AgentJamError, describeError } from "./errors.js";
import {
  constructLinkedFile,
  type FileDetails,
  type FileReceiver,
} from "./files.js";
import type { ArtifactEnvelope, Body, TaskRef } from "./protocol.js";
import { maxFrameBytes } from "./relay/frames.js";
import type { Artifact, TaskEvent } from "./types.js";

/** Anything a task can deliver or return as an artifact. */
export type ArtifactSource = ContentSource;

type Chunk = Omit<Body<ArtifactEnvelope>, "type" | "taskId">;

type Piece = string | Uint8Array;

type Labels = ReturnType<typeof metadata> & { key?: string };

// WARNING: text is measured once escaped, so half a frame leaves room for the envelope.
const chunkBytes = maxFrameBytes / 2;

export const streamFlushMs = 100;

export const maxArtifactNameBytes = 1024;

export const maxArtifactKeyLength = 256;

export const maxTextArtifactBytes = 4 * 1024 * 1024;

const textEncoder = new TextEncoder();

/**
 * Attaches a name, MIME type and optional stable key to artifact content, e.g.
 * `artifact(stream, { name: "a.md" })`. A later delivery under the same `key` replaces the artifact for requesters.
 *
 * @param content A string, `File`, or async iterable to send.
 * @param options The artifact's name, MIME type and key, a string of 1 to 256 characters.
 * @returns The labeled artifact, ready to return or deliver from a task.
 */
export const artifact = (
  content: Content,
  options: ArtifactOptions = {},
): LabeledContent => new LabeledContent(content, options);

/**
 * Checks that an artifact's key, if it has one, is a string of 1 to 256 characters.
 *
 * @param key The key to check.
 * @throws {AgentJamError} If the key is anything else.
 */
export const assertArtifactKey = (key: unknown) => {
  const isValid =
    key === undefined ||
    (typeof key === "string" &&
      key.length > 0 &&
      key.length <= maxArtifactKeyLength);

  if (isValid) return;

  const given =
    typeof key === "string"
      ? `a string of ${key.length} characters`
      : `a ${typeof key}`;

  throw new AgentJamError(
    `An artifact's key must be a non-empty string of at most ${maxArtifactKeyLength} characters, not ${given}`,
  );
};

const keyed = (key: string | undefined) => (key === undefined ? {} : { key });

const revised = (revision: number | undefined) =>
  revision === undefined ? {} : { revision };

const truncateName = (name: string) => {
  const buffer = new Uint8Array(maxArtifactNameBytes);
  const { read } = textEncoder.encodeInto(name, buffer);

  return name.slice(0, read);
};

const metadata = (name: string | undefined, mimeType: string | undefined) => ({
  ...(name ? { name: truncateName(name) } : {}),
  ...(mimeType ? { mimeType } : {}),
});

const downloadText = async (url: string, subject: string) => {
  const failure = (reason: string) =>
    new AgentJamError(`Couldn't download ${subject}: ${reason}`);

  const response = await fetch(url).catch((error: unknown) => {
    throw failure(describeError(error));
  });

  if (!response.ok) throw failure(`${response.status} ${response.statusText}`);

  return response.text();
};

const escapedBytes = (text: string) =>
  Buffer.byteLength(JSON.stringify(text)) - 2;

function* splitText(text: string): Generator<string> {
  let start = 0;
  let end = 0;
  let size = 0;

  for (const character of text) {
    const characterBytes = escapedBytes(character);
    if (size + characterBytes > chunkBytes) {
      yield text.slice(start, end);
      start = end;
      size = 0;
    }

    end += character.length;
    size += characterBytes;
  }

  yield text.slice(start, end);
}

const split = (text: string): Iterable<string> => {
  if (escapedBytes(text) <= chunkBytes) return text ? [text] : [];

  return splitText(text);
};

function* encodeText(
  artifactId: string,
  text: string,
  labels: Labels,
): Generator<Chunk> {
  const slices = text ? [...split(text)] : [""];

  for (const [index, slice] of slices.entries()) {
    yield {
      artifactId,
      kind: "text",
      ...labels,
      chunk: slice,
      last: index === slices.length - 1,
    };
  }
}

type Pieces = [Piece, ...Piece[]];

type Batch = { pieces: Pieces; final: boolean };

const measurePiece = (piece: Piece) =>
  typeof piece === "string" ? piece.length : piece.byteLength;

const joinText = (pieces: Piece[]) => {
  if (pieces.some((piece) => typeof piece !== "string")) {
    throw new AgentJamError("An artifact stream can't mix text and bytes");
  }

  return pieces.join("");
};

/**
 * Counts the pieces a stream has read from its source and sent on, so callers can wait for everything
 * read so far to be sent before sending anything of their own.
 */
export class Backlog {
  private read = 0;
  private sent = 0;
  private waiters: { target: number; resolve: () => void }[] = [];

  public recordRead() {
    this.read++;
  }

  public recordSent(count: number) {
    this.sent += count;
    this.release((target) => target <= this.sent);
  }

  /** Resolves once every piece read before this call has been sent, or the stream has closed. */
  public waitForSent(): Promise<void> {
    if (this.sent >= this.read) return Promise.resolve();

    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push({ target: this.read, resolve });

    return promise;
  }

  public close() {
    this.release(() => true);
  }

  private release(isSent: (target: number) => boolean) {
    const released = this.waiters.filter(({ target }) => isSent(target));
    this.waiters = this.waiters.filter(({ target }) => !isSent(target));

    for (const { resolve } of released) resolve();
  }
}

const waitForEither = async (milliseconds: number, signal: Promise<void>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, milliseconds);
  });

  try {
    await Promise.race([elapsed, signal]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Reads `stream` ahead of its consumer and yields every piece buffered since the last yield at once, so
 * a slow consumer sends fewer, larger chunks. Yields come at most once per `streamFlushMs` unless
 * `limit` bytes are buffered or the stream ends, and reading pauses while `limit` bytes are buffered.
 * A batch is final when the stream had ended without failing by the time it was yielded.
 */
async function* readAhead(
  stream: AsyncIterable<Piece>,
  limit: number,
  backlog: Backlog,
): AsyncGenerator<Batch> {
  const iterator = stream[Symbol.asyncIterator]();
  let buffered: Piece[] = [];
  let size = 0;
  let ended = false;
  let stopped = false;
  let failure: { error: unknown } | undefined;
  let arrived = Promise.withResolvers<void>();
  let drained = Promise.withResolvers<void>();
  let flushAt = 0;

  const isHeld = () =>
    buffered.length > 0 && !ended && size < limit && Date.now() < flushAt;

  const pump = async () => {
    try {
      while (true) {
        if (size >= limit) await drained.promise;
        if (stopped) break;

        const next = await iterator.next();
        if (next.done) break;

        buffered.push(next.value);
        size += measurePiece(next.value);
        backlog.recordRead();
        arrived.resolve();
      }
    } catch (error) {
      failure = { error };
    } finally {
      ended = true;
      arrived.resolve();
    }
  };

  void pump();

  try {
    while (true) {
      while (isHeld()) {
        await waitForEither(flushAt - Date.now(), arrived.promise);
        arrived = Promise.withResolvers();
      }

      const [first, ...rest] = buffered;

      if (first !== undefined) {
        buffered = [];
        size = 0;
        drained.resolve();
        drained = Promise.withResolvers();
        flushAt = Date.now() + streamFlushMs;
        yield { pieces: [first, ...rest], final: ended && !failure };
        // WARNING: the consumer only resumes this generator once it has sent every chunk of these pieces.
        backlog.recordSent(rest.length + 1);
        continue;
      }

      if (failure) throw failure.error;
      if (ended) return;

      await arrived.promise;
      arrived = Promise.withResolvers();
    }
  } finally {
    stopped = true;
    drained.resolve();
    // WARNING: a pending read holds the source open, so closing it must not wait for that read to settle.
    if (!ended) void Promise.resolve(iterator.return?.()).catch(() => {});
  }
}

async function* encodeStream(
  artifactId: string,
  stream: AsyncIterable<Piece>,
  labels: Labels,
  backlog: Backlog,
): AsyncGenerator<Chunk> {
  let finished = false;

  for await (const { pieces, final } of readAhead(
    stream,
    chunkBytes,
    backlog,
  )) {
    const slices = [...split(joinText(pieces))];
    finished = final && slices.length > 0;

    for (const [index, slice] of slices.entries()) {
      yield {
        artifactId,
        kind: "text",
        ...labels,
        chunk: slice,
        last: finished && index === slices.length - 1,
      };
    }
  }

  if (finished) return;

  yield { artifactId, kind: "text", ...labels, chunk: "", last: true };
}

/**
 * Splits text into wire chunks that each fit in a transport frame. A string is sliced into chunks, the
 * last of them final, while a stream sends the pieces that arrive within a flush window or while its
 * previous chunk is being sent as one, sliced the same way. A stream's last chunk is final when the
 * stream ended before it was sent, and is otherwise followed by an empty final chunk. Text is never
 * split inside a character. A stream records its progress in `backlog`.
 */
export async function* encode(
  text: string | AsyncIterable<Piece>,
  options: ArtifactOptions = {},
  backlog = new Backlog(),
): AsyncGenerator<Chunk> {
  const artifactId = crypto.randomUUID();
  const labels = {
    ...metadata(options.name, options.mimeType),
    ...keyed(options.key),
  };

  if (typeof text === "string") {
    yield* encodeText(artifactId, text, labels);
  } else {
    yield* encodeStream(artifactId, text, labels, backlog);
  }
}

/**
 * Passes a stream of bytes through, refusing any text in it.
 *
 * @param stream The stream, which should hold only bytes.
 * @yields The stream's bytes.
 * @throws {AgentJamError} Once the stream yields text.
 */
export async function* requireBytes(
  stream: AsyncIterable<Piece>,
): AsyncGenerator<Uint8Array> {
  for await (const piece of stream) {
    if (typeof piece === "string") {
      throw new AgentJamError("An artifact stream can't mix text and bytes");
    }

    yield piece;
  }
}

/**
 * Describes a file artifact by the upload holding it, in one empty last chunk the relay links to the file.
 *
 * @param file The uploaded file's name and MIME type.
 * @param options The artifact's name and MIME type, which default to the file's, and its key.
 * @param uploadId The upload holding the file.
 * @returns The artifact's only chunk.
 */
export const encodeUpload = (
  file: Pick<File, "name" | "type">,
  options: ArtifactOptions,
  uploadId: string,
): Chunk => ({
  artifactId: crypto.randomUUID(),
  kind: "file",
  ...metadata(options.name ?? file.name, options.mimeType ?? file.type),
  ...keyed(options.key),
  chunk: "",
  last: true,
  uploadId,
});

const describeFile = ({
  artifactId,
  name,
  mimeType,
  key,
  revision,
  size,
}: ArtifactEnvelope): FileDetails => ({
  id: artifactId,
  name: name ?? artifactId,
  ...(mimeType ? { mimeType } : {}),
  ...(size === undefined ? {} : { size }),
  ...keyed(key),
  ...revised(revision),
});

const assembleText = (
  { artifactId: id, name, mimeType, key, revision }: ArtifactEnvelope,
  text: string,
): Artifact => ({
  id,
  type: "text",
  text,
  ...metadata(name, mimeType),
  ...keyed(key),
  ...revised(revision),
});

/**
 * Rebuilds artifacts from their wire chunks, turning each chunk into requester-facing events. Text
 * arrives in chunks, while a file arrives as one envelope whose `url` links to the stored file.
 */
export class ArtifactAssembler {
  private readonly partials = new Map<string, string[]>();

  constructor(
    private readonly receiver: FileReceiver,
    private readonly origin: TaskRef | undefined,
  ) {}

  public async add(envelope: ArtifactEnvelope): Promise<TaskEvent[]> {
    const { artifactId, key, last, url } = envelope;

    if (url) {
      this.partials.delete(artifactId);

      return [
        {
          type: "artifact",
          artifact: await this.assembleLinked(envelope, url),
        },
      ];
    }

    if (envelope.kind === "file") {
      throw new AgentJamError(
        `File artifact ${artifactId} arrived without a link to the stored file`,
      );
    }

    const piece = envelope.chunk;
    const pieces = this.partials.get(artifactId) ?? [];
    const streamed = !last || pieces.length > 0;
    const events: TaskEvent[] =
      streamed && piece.length > 0
        ? [{ type: "delta", artifactId, ...keyed(key), chunk: piece }]
        : [];

    pieces.push(piece);
    if (!last) {
      this.partials.set(artifactId, pieces);
      return events;
    }

    this.partials.delete(artifactId);
    return [
      ...events,
      { type: "artifact", artifact: assembleText(envelope, pieces.join("")) },
    ];
  }

  private async assembleLinked(envelope: ArtifactEnvelope, url: string) {
    if (envelope.kind === "text") {
      const text = await downloadText(url, `artifact ${envelope.artifactId}`);

      return assembleText(envelope, text);
    }

    return constructLinkedFile(
      describeFile(envelope),
      url,
      this.receiver.accessFile(this.origin, "artifact", envelope.artifactId),
    );
  }
}
