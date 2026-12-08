import type { Content, ContentOptions, ContentSource } from "./content.js";
import {
  DiskFile,
  isRemoteFile,
  LabeledContent,
  peekStream,
  unlabel,
} from "./content.js";
import { AgentJamError } from "./errors.js";
import {
  constructLinkedFile,
  findFileSource,
  type FileReceiver,
} from "./files.js";
import type { AttachmentRef, TaskRef } from "./protocol.js";
import {
  defaultMimeType,
  isSized,
  type UploadSource,
} from "./relay/uploads.js";
import type { Attachment } from "./types.js";

/** Anything a requester can attach to a task. Streams upload as they're read, a part at a time. */
export type AttachmentSource = ContentSource;

/**
 * Attaches a name and MIME type to attachment content, e.g. `attachment(csv, { name: "q3.csv" })`. Labels rename a
 * file received from a task this agent is part of without uploading it again.
 *
 * @param content A string, `File`, received file, or async iterable to attach.
 * @param options The attachment's name and MIME type.
 * @returns The labeled attachment, ready to pass in `attachments`.
 */
export const attachment = (
  content: Content,
  options: ContentOptions = {},
): LabeledContent => new LabeledContent(content, options);

/** The most an envelope's attachments may total, which the relay enforces too. */
export const maxAttachmentBytes = 8 * 1024 ** 3;

/** A received file an envelope forwards by its task file rather than uploading, along with its size when known. */
export class ForwardedFile {
  constructor(
    public readonly ref: AttachmentRef,
    public readonly size: number | undefined,
  ) {}
}

/** What an envelope attaches: a received file it forwards, or content it uploads. */
export type AttachmentEntry = ForwardedFile | UploadSource;

const textEncoder = new TextEncoder();

async function* encodePieces(
  stream: AsyncIterable<string | Uint8Array>,
): AsyncGenerator<Uint8Array> {
  for await (const piece of stream) {
    yield typeof piece === "string" ? textEncoder.encode(piece) : piece;
  }
}

/**
 * Turns an attachment source into what uploads, without reading a stream past its first piece. Text
 * defaults to `text/plain`, a stream counts as text when its first piece is, and labels take precedence
 * over a file's own name and type.
 *
 * @param source The content, optionally labeled.
 * @returns The file or stream to upload.
 */
export const constructUpload = async (
  source: AttachmentSource,
): Promise<UploadSource> => {
  const { content, options } = unlabel(source);

  if (content instanceof DiskFile) return content.relabel(options);

  if (content instanceof File) {
    if (!options.name && !options.mimeType) return content;

    return new File([content], options.name ?? content.name, {
      type: options.mimeType ?? content.type,
    });
  }

  if (typeof content === "string") {
    return new File([content], options.name ?? "attachment.txt", {
      type: options.mimeType ?? "text/plain",
    });
  }

  const { first, stream } = await peekStream(content);
  const isText = first === undefined || typeof first === "string";

  return {
    name: options.name ?? (isText ? "attachment.txt" : "attachment"),
    type: options.mimeType ?? (isText ? "text/plain" : defaultMimeType),
    stream: encodePieces(stream),
  };
};

/**
 * Turns a received file of a known task file into a forward under a fresh attachment id, whose labels override the
 * file's name and MIME type.
 *
 * @param source The content, optionally labeled.
 * @returns The forward, or `undefined` for content that uploads instead.
 */
export const constructForward = (
  source: AttachmentSource,
): ForwardedFile | undefined => {
  const { content, options } =
    source instanceof LabeledContent ? source : new LabeledContent(source, {});

  if (!isRemoteFile(content)) return undefined;

  const taskFile = findFileSource(content);
  if (!taskFile) return undefined;

  const ref = {
    attachmentId: crypto.randomUUID(),
    source: taskFile,
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.mimeType === undefined ? {} : { mimeType: options.mimeType }),
  };

  return new ForwardedFile(ref, content.size);
};

/**
 * Turns an attachment source into a forward when it's a received file of a known task file, and otherwise into
 * what uploads.
 *
 * @param source The content, optionally labeled.
 * @returns The forward, or the file or stream to upload.
 */
export const constructAttachmentEntry = async (
  source: AttachmentSource,
): Promise<AttachmentEntry> =>
  constructForward(source) ?? constructUpload(source);

const measureEntry = (entry: AttachmentEntry) => {
  if (entry instanceof ForwardedFile) return entry.size ?? 0;

  return isSized(entry) ? entry.size : 0;
};

/**
 * Checks that the files of one envelope whose sizes are known, forwarded or uploaded, fit in 8 GiB together.
 *
 * @param entries The envelope's forwards, files and streams. Streams and forwards of unknown size count as empty.
 * @throws {AgentJamError} If the files total more than 8 GiB.
 */
export const assertAttachmentTotal = (entries: AttachmentEntry[]) => {
  const total = entries.reduce((sum, entry) => sum + measureEntry(entry), 0);

  if (total <= maxAttachmentBytes) return;

  throw new AgentJamError(
    `An envelope's attachments can total at most 8 GiB, not ${total} bytes`,
  );
};

/**
 * Wraps an attachment the relay linked for this agent in a handle that downloads it only once read.
 *
 * @param ref The attachment's id, metadata and signed link.
 * @param receiver Hands the attachment the access it reads with.
 * @param origin The task the attachment belongs to, through which its link renews.
 * @returns The attachment's handle.
 * @throws {AgentJamError} If the relay sent no link.
 */
export const receiveAttachment = (
  { attachmentId, name, mimeType, size, url }: AttachmentRef,
  receiver: FileReceiver,
  origin: TaskRef | undefined,
): Attachment => {
  if (!url) {
    throw new AgentJamError(
      `The relay sent attachment ${attachmentId} without a link to download it`,
    );
  }

  const details = {
    id: attachmentId,
    name: name ?? attachmentId,
    ...(mimeType === undefined ? {} : { mimeType }),
    ...(size === undefined ? {} : { size }),
  };

  return constructLinkedFile(
    details,
    url,
    receiver.accessFile(origin, "attachment", attachmentId),
  );
};

/**
 * Wraps every attachment the relay linked for this agent in a handle, in order.
 *
 * @param refs The attachments' ids, metadata and signed links.
 * @param receiver Hands each attachment the access it reads with.
 * @param origin The task the attachments belong to, through which their links renew.
 * @returns The attachments' handles.
 * @throws {AgentJamError} If the relay sent any without a link.
 */
export const receiveAttachments = (
  refs: AttachmentRef[] = [],
  receiver: FileReceiver,
  origin?: TaskRef,
) => refs.map((ref) => receiveAttachment(ref, receiver, origin));
