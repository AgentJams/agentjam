import { Buffer } from "node:buffer";
import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import { AgentJamError } from "./errors.js";
import type { RemoteFile } from "./types.js";

/**
 * Content an artifact or attachment can carry. Async iterables, such as LLM text streams, stream as artifacts, and files
 * opened with `fileAt()` read from disk as they upload. Received files attached from a task this agent is part of
 * forward without being downloaded or uploaded again, and otherwise forward by streaming their bytes.
 */
export type Content =
  string | File | RemoteFile | AsyncIterable<string | Uint8Array>;

/** Content that holds its bytes or streams them, which a received file turns into once forwarded. */
export type LocalContent = Exclude<Content, RemoteFile>;

/** Metadata attached with `artifact()` or `attachment()`. Both fields take precedence over those of a file. */
export type ContentOptions = {
  /** The content's name, such as a file name. */
  name?: string;
  /** The content's MIME type. */
  mimeType?: string;
};

/** Metadata attached with `artifact()`, which can also name a stable key. */
export type ArtifactOptions = ContentOptions & {
  /** A stable key of 1 to 256 characters. A later delivery with the same key replaces the artifact for requesters. */
  key?: string;
};

/** Content with metadata attached. Build one with `artifact()` or `attachment()`. */
export class LabeledContent {
  constructor(
    /** The content to send. */
    public readonly content: Content,
    /** The name, MIME type and key attached to the content. */
    public readonly options: ArtifactOptions,
  ) {}
}

/** Content, optionally labeled with a name and MIME type. */
export type ContentSource = Content | LabeledContent;

/**
 * Checks whether content is a file received from another agent, rather than one held locally.
 *
 * @param content The content to check.
 * @returns Whether the content is a received file.
 */
export const isRemoteFile = (content: Content): content is RemoteFile =>
  typeof content === "object" &&
  !(content instanceof File) &&
  !(content instanceof DiskFile) &&
  "save" in content &&
  typeof content.save === "function";

/**
 * Separates a source's content from its labels, turning a received file into a stream labeled with its name and MIME
 * type.
 *
 * @param source The content, optionally labeled.
 * @returns The content and its labels, empty when it has none.
 */
export const unlabel = (
  source: ContentSource,
): { content: LocalContent; options: ArtifactOptions } => {
  const { content, options } =
    source instanceof LabeledContent ? source : new LabeledContent(source, {});

  if (!isRemoteFile(content)) return { content, options };

  const { name, mimeType } = content;

  return {
    content: content.stream(),
    options: {
      name,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...options,
    },
  };
};

/**
 * Reads a stream's first piece without losing it, so callers can tell text from bytes before reading on.
 *
 * @param stream The stream to peek into.
 * @returns The first piece, if the stream has one, and a stream of every piece from the first on.
 */
export const peekStream = async <Piece>(stream: AsyncIterable<Piece>) => {
  const iterator = stream[Symbol.asyncIterator]();
  const head = await iterator.next();

  async function* replay(): AsyncGenerator<Piece> {
    if (head.done) return;

    yield head.value;
    yield* { [Symbol.asyncIterator]: () => iterator };
  }

  return { first: head.done ? undefined : head.value, stream: replay() };
};

/** A file on disk that reads a range at a time as it uploads, so sending one of any size keeps memory flat. Open one with `fileAt()`. */
export class DiskFile {
  constructor(
    /** Where the file is. */
    public readonly path: string,
    /** The file's name. */
    public readonly name: string,
    /** The file's MIME type, or an empty string when unknown. */
    public readonly type: string,
    /** The file's size in bytes when it was opened. */
    public readonly size: number,
    private readonly modifiedAt: number,
  ) {}

  /**
   * Reads a range of the file's bytes.
   *
   * @param start The first byte to read.
   * @param end The byte after the last one to read.
   * @returns The bytes, as a blob.
   * @throws {AgentJamError} If the file changed since it was opened.
   */
  public async readRange(start: number, end: number) {
    const handle = await open(this.path);

    try {
      const { size, mtimeMs } = await handle.stat();
      if (size !== this.size || mtimeMs !== this.modifiedAt) {
        throw new AgentJamError(
          `File ${this.path} changed after it was opened`,
        );
      }

      const length = Math.max(0, Math.min(end, size) - start);
      const { buffer, bytesRead } = await handle.read({
        buffer: Buffer.alloc(length),
        position: start,
      });

      return new Blob([buffer.subarray(0, bytesRead)], { type: this.type });
    } finally {
      await handle.close();
    }
  }

  /**
   * Relabels the file without reopening it.
   *
   * @param options The name and MIME type that replace the file's own.
   * @returns The relabeled file.
   */
  public relabel({ name = this.name, mimeType = this.type }: ContentOptions) {
    return new DiskFile(this.path, name, mimeType, this.size, this.modifiedAt);
  }
}

/**
 * Opens a file on disk to send, read a range at a time so one of any size keeps memory flat, e.g.
 * `attachments: [await fileAt("q3.csv", { mimeType: "text/csv" })]`.
 *
 * @param path Where the file is.
 * @param options The file's name, which defaults to the path's last segment, and its MIME type.
 * @returns The file, which refuses to read once it changes on disk.
 * @throws If no file is at `path`.
 */
export const fileAt = async (
  path: string,
  { name = basename(path), mimeType = "" }: ContentOptions = {},
) => {
  const { size, mtimeMs } = await stat(path);

  return new DiskFile(path, name, mimeType, size, mtimeMs);
};

/**
 * Reads a range of a file's bytes, whether it's held in memory or on disk.
 *
 * @param file The file to read.
 * @param start The first byte to read.
 * @param end The byte after the last one to read.
 * @returns The bytes, as a blob.
 */
export const readRange = async (
  file: File | DiskFile,
  start: number,
  end: number,
): Promise<Blob> =>
  file instanceof File ? file.slice(start, end) : file.readRange(start, end);
