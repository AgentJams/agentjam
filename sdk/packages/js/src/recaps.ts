import {
  constructLinkedFile,
  constructUnavailableFile,
  type FileAccess,
  type FileReceiver,
} from "./files.js";
import type {
  AttachmentRef,
  FileRef,
  RecappedArtifactRef,
  TaskRecapRef,
  TaskRef,
} from "./protocol.js";
import type { RecappedArtifact, RemoteFile, TaskRecap } from "./types.js";

type FileFields = Pick<
  RecappedArtifactRef,
  "name" | "mimeType" | "url" | "size" | "key"
>;

const constructFile = (
  id: string,
  { name, mimeType, url, size, key }: FileFields,
  access: FileAccess,
): RemoteFile => {
  const details = {
    id,
    name: name ?? id,
    ...(mimeType === undefined ? {} : { mimeType }),
    ...(size === undefined ? {} : { size }),
    ...(key === undefined ? {} : { key }),
  };

  if (url) return constructLinkedFile(details, url, access);

  return constructUnavailableFile(
    details,
    `The relay kept no copy of file ${details.name} to download`,
    access,
  );
};

/** Returns the file artifacts of a recapped task, newest first, or none without a recap. */
export const listRecappedFiles = (recap: TaskRecap | undefined) =>
  recap?.artifacts.filter(
    (artifact): artifact is RemoteFile => artifact.type === "file",
  ) ?? [];

/**
 * Finds a file an earlier task produced by its name, such as the bundle a follow-up builds on.
 *
 * @param recap The earlier task's recap, such as `proposal.previous`.
 * @param name The file's name.
 * @returns The recap's first file artifact with that name, or `undefined` when there's none or no recap.
 */
export const findRecappedFile = (recap: TaskRecap | undefined, name: string) =>
  listRecappedFiles(recap).find((file) => file.name === name);

/**
 * Turns a relay's recap of a task into the one agents read, whose files download only once read.
 *
 * @param recap The recap as the relay sent it.
 * @param receiver Hands each of the recap's files the access it reads with.
 * @returns The recap, with its dates parsed.
 */
export const recapFromWire = (
  {
    taskId,
    attachments = [],
    artifacts,
    omitted = [],
    createdAt,
    endedAt,
    ...recap
  }: TaskRecapRef,
  receiver: FileReceiver,
): TaskRecap => {
  const origin: TaskRef = { requester: recap.requester, taskId };

  const accessFile = (kind: FileRef["kind"], id: string) =>
    receiver.accessFile(origin, kind, id);

  const recapArtifact = (ref: RecappedArtifactRef): RecappedArtifact => {
    const {
      artifactId,
      kind,
      name,
      mimeType,
      key,
      text = "",
      length,
      truncated,
    } = ref;

    if (kind === "file") {
      return constructFile(artifactId, ref, accessFile("artifact", artifactId));
    }

    return {
      id: artifactId,
      type: "text",
      text,
      ...(length === undefined ? {} : { length }),
      ...(truncated ? { truncated } : {}),
      ...(name === undefined ? {} : { name }),
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(key === undefined ? {} : { key }),
      read: truncated
        ? () => receiver.readText(origin, artifactId)
        : async () => text,
    };
  };

  const recapAttachment = ({ attachmentId, ...ref }: AttachmentRef) =>
    constructFile(attachmentId, ref, accessFile("attachment", attachmentId));

  return {
    ...recap,
    id: taskId,
    attachments: attachments.map(recapAttachment),
    artifacts: artifacts.map(recapArtifact),
    omitted,
    createdAt: new Date(createdAt),
    ...(endedAt === undefined ? {} : { endedAt: new Date(endedAt) }),
  };
};
