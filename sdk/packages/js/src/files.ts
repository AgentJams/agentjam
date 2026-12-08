import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { type BackoffTiming, computeBackoff } from "./backoff.js";
import { AgentJamError, describeError } from "./errors.js";
import type { FileRef, TaskRef, TextRef } from "./protocol.js";
import {
  defaultRetry,
  isRetryable,
  maxFailures,
  StorageRefusal,
} from "./storage.js";
import type { RemoteFile } from "./types.js";

/** What a received file shows before it's read. */
export type FileDetails = Pick<
  RemoteFile,
  "id" | "name" | "mimeType" | "size" | "key" | "revision"
>;

/**
 * How received files read: how much they may hold in memory, which task file they are, and how a download renews its
 * expired link.
 */
export type FileAccess = {
  maxBufferedBytes: number;
  source?: FileRef | undefined;
  relink?: (() => Promise<string>) | undefined;
  retry?: BackoffTiming;
};

export const defaultMaxBufferedBytes = 64 * 1024 * 1024;

const textDecoder = new TextDecoder();

const sources = new WeakMap<RemoteFile, FileRef>();

/**
 * Pulls a linked file through as many requests as it takes, asking for the bytes after the last one it
 * received whenever a request drops, and renewing its link once a request is refused as expired.
 */
class ResumableDownload {
  private offset = 0;
  private etag: string | undefined;
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private failures = 0;
  private relinked = false;

  constructor(
    private url: string,
    private readonly subject: string,
    private readonly access: FileAccess,
  ) {}

  public async pull(controller: ReadableStreamDefaultController<Uint8Array>) {
    while (true) {
      try {
        this.reader ??= await this.openBody();
        const { done, value } = await this.reader.read();
        if (done) return controller.close();

        this.offset += value.byteLength;
        this.failures = 0;
        this.relinked = false;

        return controller.enqueue(value);
      } catch (error) {
        this.reader = undefined;
        await this.recover(error);
      }
    }
  }

  public async cancel(reason: unknown) {
    await this.reader?.cancel(reason);
  }

  private async openBody() {
    const response = await fetch(this.url, {
      headers: this.constructHeaders(),
    });
    if (!response.ok) throw new StorageRefusal(response.status);

    if (this.offset > 0 && response.status !== 206) {
      throw new AgentJamError(
        `Couldn't resume ${this.subject}: storage ignored the requested range`,
      );
    }

    if (this.offset === 0)
      this.etag = response.headers.get("etag") ?? undefined;
    if (!response.body) return new ReadableStream<Uint8Array>().getReader();

    return response.body.getReader();
  }

  private constructHeaders(): Record<string, string> {
    if (this.offset === 0) return {};

    return {
      range: `bytes=${this.offset}-`,
      ...(this.etag === undefined ? {} : { "if-match": this.etag }),
    };
  }

  private async recover(error: unknown) {
    const { relink, retry = defaultRetry } = this.access;
    const isExpired = error instanceof StorageRefusal && error.status === 403;

    if (isExpired && relink && !this.relinked) {
      this.relinked = true;
      this.url = await relink();

      return;
    }

    if (!isRetryable(error) || this.failures >= maxFailures) {
      throw this.describeFailure(error);
    }

    await sleep(computeBackoff(this.failures, retry));
    this.failures += 1;
  }

  private describeFailure(error: unknown) {
    if (error instanceof AgentJamError) return error;

    const reason =
      error instanceof StorageRefusal && error.status === 412
        ? "the file changed while it downloaded"
        : describeError(error);

    return new AgentJamError(`Couldn't download ${this.subject}: ${reason}`);
  }
}

const describeOversized = (subject: string, maxBytes: number) =>
  new AgentJamError(
    `Can't read ${subject} into memory, since it's over the ${maxBytes}-byte maxBufferedBytes. Read it with stream() or save() instead`,
  );

const bufferStream = async (
  stream: ReadableStream<Uint8Array>,
  subject: string,
  maxBytes: number,
) => {
  const chunks: Uint8Array[] = [];
  let size = 0;

  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > maxBytes) throw describeOversized(subject, maxBytes);

    chunks.push(chunk);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
};

const saveStream = async (stream: ReadableStream<Uint8Array>, path: string) => {
  try {
    await pipeline(stream, createWriteStream(path));
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
};

const constructRemoteFile = (
  details: FileDetails,
  openStream: () => ReadableStream<Uint8Array>,
  { maxBufferedBytes }: FileAccess,
): RemoteFile => {
  const subject = `file ${details.name}`;

  const readBytes = async () => {
    if ((details.size ?? 0) > maxBufferedBytes) {
      throw describeOversized(subject, maxBufferedBytes);
    }

    return bufferStream(openStream(), subject, maxBufferedBytes);
  };

  return {
    ...details,
    type: "file",
    stream: openStream,
    save: (path) => saveStream(openStream(), path),
    bytes: readBytes,
    text: async () => textDecoder.decode(await readBytes()),
    file: async () =>
      new File([await readBytes()], details.name, {
        type: details.mimeType ?? "",
      }),
  };
};

/**
 * Wraps a file the relay linked in a handle that downloads it only once read, resuming dropped downloads. A handle
 * of a known task file forwards by that file when attached, without being downloaded or uploaded again.
 *
 * @param details The file's id, name, MIME type, size and revision.
 * @param url The relay's signed link to the file.
 * @param access How much the file may buffer, which task file it is, and how its link renews.
 * @returns The file's handle.
 */
export const constructLinkedFile = (
  details: FileDetails,
  url: string,
  access: FileAccess,
): RemoteFile => {
  const file = constructRemoteFile(
    details,
    () => {
      const download = new ResumableDownload(
        url,
        `file ${details.name}`,
        access,
      );

      return new ReadableStream<Uint8Array>(
        {
          pull: (controller) => download.pull(controller),
          cancel: (reason) => download.cancel(reason),
        },
        { highWaterMark: 0 },
      );
    },
    access,
  );

  if (access.source) sources.set(file, access.source);

  return file;
};

/**
 * Finds the task file a received file's handle reads, by which it forwards without being downloaded or uploaded again.
 *
 * @param file The received file's handle.
 * @returns The task file, or `undefined` when the handle isn't one of a known task file.
 */
export const findFileSource = (file: RemoteFile): FileRef | undefined =>
  sources.get(file);

/**
 * Wraps a file the relay knows of but can't link, such as one it kept no copy of, in a handle whose reads fail.
 *
 * @param details The file's id, name, MIME type, size and revision.
 * @param reason Why the file can't be read.
 * @param access How much the file may buffer.
 * @returns The file's handle.
 */
export const constructUnavailableFile = (
  details: FileDetails,
  reason: string,
  access: FileAccess,
): RemoteFile =>
  constructRemoteFile(
    details,
    () =>
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.error(new AgentJamError(reason)),
      }),
    access,
  );

/**
 * Hands each received file the access it reads with, renewing the links of files that belong to a known task, and
 * reads the texts a relay cut short whole.
 */
export class FileReceiver {
  constructor(
    private readonly maxBufferedBytes: number,
    private readonly linkFile: (file: FileRef) => Promise<string>,
    private readonly readWholeText: (text: TextRef) => Promise<string>,
  ) {}

  public readText(origin: TaskRef, artifactId: string) {
    return this.readWholeText({ ...origin, artifactId });
  }

  public accessFile(
    origin: TaskRef | undefined,
    kind: FileRef["kind"],
    id: string,
  ): FileAccess {
    const source = origin && { ...origin, kind, id };

    return {
      maxBufferedBytes: this.maxBufferedBytes,
      ...(source && { source, relink: () => this.linkFile(source) }),
    };
  }
}

/**
 * Wraps a file already in memory in the same handle as a linked file.
 *
 * @param details The file's id, name, MIME type and revision.
 * @param blob The file's bytes.
 * @param access How much the file may buffer.
 * @returns The file's handle.
 */
export const constructMemoryFile = (
  details: Omit<FileDetails, "size">,
  blob: Blob,
  access: FileAccess,
): RemoteFile =>
  constructRemoteFile(
    { ...details, size: blob.size },
    () => blob.stream(),
    access,
  );
