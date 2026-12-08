import { DiskFile, readRange } from "../content.js";
import { AgentJamError, describeError } from "../errors.js";
import { isRetryable, retryStorage, StorageRefusal } from "../storage.js";
import { agentNameHeader } from "./endpoints.js";
import type { Account } from "./profiles.js";
import { messageOf } from "./profiles.js";

/** A file of unknown length that uploads as its bytes arrive, such as a stream a task produces. */
export type StreamedFile = {
  name: string;
  type: string;
  stream: AsyncIterable<Uint8Array>;
};

/** A file whose size is known before it uploads, read a range at a time. */
export type SizedFile = File | DiskFile;

/** What uploads: a file of known size or a stream. */
export type UploadSource = SizedFile | StreamedFile;

type UploadSlot = {
  uploadId: string;
  url: string;
  fields: Record<string, string>;
};

type SessionSlot = { uploadId: string; partSize: number; maxParts: number };

type SignedParts = { parts: { number: number; url: string }[] };

/** The MIME type an upload falls back to when its file has none. */
export const defaultMimeType = "application/octet-stream";

/** The largest file that uploads in one presigned form. Larger files and long streams upload in parts. */
export const maxFormBytes = 32 * 1024 * 1024;

const partConcurrency = 4;

/**
 * Checks whether an upload's size is known before it uploads.
 *
 * @param source The file or stream to upload.
 * @returns Whether it's a file of known size.
 */
export const isSized = (source: UploadSource): source is SizedFile =>
  source instanceof File || source instanceof DiskFile;

const isExpired = (error: unknown) =>
  error instanceof StorageRefusal && error.status === 403;

const describeUpload = ({ name, type }: UploadSource) => ({
  name: name || "attachment",
  mimeType: type || defaultMimeType,
});

/** Calls the AgentJam API's upload routes as one agent, until the caller's signal aborts or the upload cancels itself. */
class UploadClient {
  public readonly signal: AbortSignal;
  private readonly canceled = new AbortController();

  constructor(
    private readonly account: Account,
    private readonly agent: string,
    signal: AbortSignal | undefined,
  ) {
    this.signal = signal
      ? AbortSignal.any([signal, this.canceled.signal])
      : this.canceled.signal;
  }

  public cancel() {
    this.canceled.abort(new AgentJamError("The upload was canceled"));
  }

  public async request<T>(path: string, method: string, body?: unknown) {
    const { apiUrl, apiKey } = this.account;
    const response = await fetch(`${apiUrl}/uploads${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        [agentNameHeader]: encodeURIComponent(this.agent),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: this.signal,
    });

    if (!response.ok) throw new AgentJamError(await messageOf(response));

    const { data } = (await response.json()) as { data: T };

    return data;
  }

  public detachSignal() {
    return new UploadClient(this.account, this.agent, undefined);
  }

  public async send(url: string, init: RequestInit) {
    const response = await fetch(url, { ...init, signal: this.signal });

    await response.body?.cancel();
    if (!response.ok) throw new StorageRefusal(response.status);
  }
}

/** Runs part uploads a few at a time, keeping the first failure to throw once the caller next adds or drains. */
class PartQueue {
  private readonly pending = new Set<Promise<void>>();
  private failure: { error: unknown } | undefined;

  public async add(store: () => Promise<void>) {
    while (this.pending.size >= partConcurrency) {
      await Promise.race(this.pending);
    }

    this.throwFailure();

    const stored: Promise<void> = store()
      .catch((error: unknown) => {
        this.failure ??= { error };
      })
      .finally(() => this.pending.delete(stored));

    this.pending.add(stored);
  }

  public async drain() {
    await this.settle();
    this.throwFailure();
  }

  public async settle() {
    await Promise.all(this.pending);
  }

  private throwFailure() {
    if (this.failure) throw this.failure.error;
  }
}

// Invariant: `size` is the total byte length of `pieces`.
class ByteBuffer {
  public size = 0;
  private pieces: Uint8Array<ArrayBuffer>[] = [];

  public push(piece: Uint8Array) {
    this.pieces.push(new Uint8Array(piece));
    this.size += piece.byteLength;
  }

  public take(count: number) {
    const taken: Uint8Array<ArrayBuffer>[] = [];
    let remaining = count;

    while (remaining > 0) {
      const piece = this.pieces.shift();
      if (!piece) break;

      taken.push(piece.subarray(0, remaining));
      if (piece.byteLength > remaining) {
        this.pieces.unshift(piece.subarray(remaining));
      }

      remaining -= Math.min(remaining, piece.byteLength);
    }

    this.size -= count - remaining;
    return new Blob(taken);
  }
}

/** An open upload session, whose parts each sign just before they upload so no link expires waiting. */
class UploadSession {
  constructor(
    private readonly client: UploadClient,
    private readonly slot: SessionSlot,
  ) {}

  public static async open(client: UploadClient, source: UploadSource) {
    const size = isSized(source) ? { size: source.size } : {};
    const slot = await client.request<SessionSlot>("/sessions", "POST", {
      ...describeUpload(source),
      ...size,
    });

    return new UploadSession(client, slot);
  }

  public get partSize() {
    return this.slot.partSize;
  }

  public get maxParts() {
    return this.slot.maxParts;
  }

  public storePart(number: number, body: Blob) {
    return retryStorage(
      async () => {
        const url = await this.signPart(number, body.size);
        await this.client.send(url, { method: "PUT", body });
      },
      {
        isWorthRetry: (error) => isExpired(error) || isRetryable(error),
        signal: this.client.signal,
      },
    );
  }

  public async complete() {
    const { uploadId } = await retryStorage(
      () =>
        this.client.request<{ uploadId: string }>(
          `${this.path}/complete`,
          "POST",
        ),
      { signal: this.client.signal },
    );

    return uploadId;
  }

  public async abort() {
    await this.client
      .detachSignal()
      .request(this.path, "DELETE")
      .catch(() => {});
  }

  private get path() {
    return `/sessions/${encodeURIComponent(this.slot.uploadId)}`;
  }

  private async signPart(number: number, size: number) {
    const { parts } = await this.client.request<SignedParts>(
      `${this.path}/parts`,
      "POST",
      { parts: [{ number, size }] },
    );

    const signed = parts.find((part) => part.number === number);
    if (!signed) throw new AgentJamError(`The API signed no part ${number}`);

    return signed.url;
  }
}

const uploadForm = async (client: UploadClient, source: SizedFile) => {
  const file =
    source instanceof File
      ? source
      : new File([await source.readRange(0, source.size)], source.name, {
          type: source.type,
        });

  const { uploadId, url, fields } = await client.request<UploadSlot>(
    "",
    "POST",
    { ...describeUpload(file), size: file.size },
  );

  const constructForm = () => {
    const form = new FormData();

    for (const [field, value] of Object.entries(fields)) {
      form.append(field, value);
    }

    form.append("file", file);
    return form;
  };

  await retryStorage(
    () => client.send(url, { method: "POST", body: constructForm() }),
    { signal: client.signal },
  );

  return uploadId;
};

const fillSession = async (
  client: UploadClient,
  session: UploadSession,
  storeParts: (queue: PartQueue) => Promise<void>,
) => {
  const queue = new PartQueue();

  try {
    await storeParts(queue);
    await queue.drain();

    return await session.complete();
  } catch (error) {
    client.cancel();
    await queue.settle();
    await session.abort();
    throw error;
  }
};

const uploadParts = async (client: UploadClient, file: SizedFile) => {
  const session = await UploadSession.open(client, file);
  const { partSize, maxParts } = session;

  return fillSession(client, session, async (queue) => {
    for (let number = 1; number <= maxParts; number++) {
      const start = (number - 1) * partSize;
      await queue.add(async () =>
        session.storePart(
          number,
          await readRange(file, start, start + partSize),
        ),
      );
    }
  });
};

const uploadStream = async (client: UploadClient, source: StreamedFile) => {
  const iterator = source.stream[Symbol.asyncIterator]();
  const buffer = new ByteBuffer();

  const readPiece = async () => {
    const next = await iterator.next();
    if (!next.done) buffer.push(next.value);

    return !next.done;
  };

  try {
    let isOpen = true;
    while (isOpen && buffer.size <= maxFormBytes) isOpen = await readPiece();

    if (!isOpen) {
      const file = new File([buffer.take(buffer.size)], source.name, {
        type: source.type,
      });

      return await uploadForm(client, file);
    }

    const session = await UploadSession.open(client, source);
    const { partSize } = session;
    let number = 0;

    return await fillSession(client, session, async (queue) => {
      while (isOpen || buffer.size > 0) {
        if (isOpen && buffer.size <= partSize) {
          isOpen = await readPiece();
          continue;
        }

        const part = ++number;
        const body = buffer.take(partSize);
        await queue.add(() => session.storePart(part, body));
      }
    });
  } finally {
    await iterator.return?.();
  }
};

/**
 * Uploads a file straight to storage through links the AgentJam API signs: in one presigned form up to
 * 32 MiB, and otherwise in parts of an upload session, a few at a time, each retried on its own. Streams
 * read only as far as the parts uploading need, so memory stays flat however long they run.
 *
 * @param account The API and key to request the links from.
 * @param agent The name of the agent uploading the file.
 * @param source The file or stream to upload.
 * @param signal Aborts the upload, along with its session.
 * @returns The upload's id, which an envelope can attach.
 * @throws {AgentJamError} If the API refuses the upload or storage keeps rejecting it.
 */
export const uploadFile = async (
  account: Account,
  agent: string,
  source: UploadSource,
  signal?: AbortSignal,
) => {
  const client = new UploadClient(account, agent, signal);

  try {
    if (!isSized(source)) return await uploadStream(client, source);
    if (source.size <= maxFormBytes) return await uploadForm(client, source);

    return await uploadParts(client, source);
  } catch (error) {
    signal?.throwIfAborted();
    throw new AgentJamError(
      `Couldn't upload "${source.name}": ${describeError(error)}`,
    );
  }
};
