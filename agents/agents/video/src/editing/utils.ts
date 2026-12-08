import type { Attachment, AttachmentMatch } from "@agentjam/sdk";
import { guidanceFiles } from "../guidance/utils.js";
import type { ProductionChanges } from "../production/types.js";
import {
  CODE_EXTENSION,
  IMAGE_EXTENSION,
  IMAGE_MIME_TYPES,
  MAX_EDIT_IMAGE_BYTES,
  MAX_EDIT_IMAGES,
  MAX_REFERENCE_FILES,
  MAX_REFERENCE_TEXT_BYTES,
  MAX_REFERENCE_VIDEO_BYTES,
  PROJECT_FILE_TYPES,
  REFERENCE_DOCUMENT_EXTENSION,
  VIDEO_FILE_TYPES,
} from "./constants.js";
import type { EditableFile, ProjectChanges, SourceFootage } from "./types.js";

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isOfType = ({ name, mimeType }: Attachment, types: AttachmentMatch[]) =>
  types.some((type) =>
    "extension" in type
      ? name.toLowerCase().endsWith(type.extension)
      : mimeType === type.mimeType,
  );

export const editableFile = (
  attachments: Attachment[],
): EditableFile | undefined => {
  const project = attachments.find((file) =>
    isOfType(file, PROJECT_FILE_TYPES),
  );

  const video = attachments.find((file) => isOfType(file, VIDEO_FILE_TYPES));

  if (project) return { kind: "project", file: project };

  if (video) return { kind: "video", file: video };

  return undefined;
};

export const editImages = (attachments: Attachment[]) =>
  attachments
    .filter(
      ({ name, mimeType = "", size = 0 }) =>
        (IMAGE_MIME_TYPES.includes(mimeType) || IMAGE_EXTENSION.test(name)) &&
        size <= MAX_EDIT_IMAGE_BYTES,
    )
    .slice(0, MAX_EDIT_IMAGES);

const isCode = ({ name }: Attachment) => CODE_EXTENSION.test(name);

export const editDocuments = (attachments: Attachment[]) =>
  guidanceFiles(attachments.filter((file) => !isCode(file)));

const isReference = (file: Attachment, footage: SourceFootage) => {
  const { name, size = 0 } = file;

  if (isCode(file) || REFERENCE_DOCUMENT_EXTENSION.test(name))
    return size <= MAX_REFERENCE_TEXT_BYTES;

  return (
    footage.kind === "canvas" &&
    isOfType(file, VIDEO_FILE_TYPES) &&
    size <= MAX_REFERENCE_VIDEO_BYTES
  );
};

export const referenceFiles = (
  attachments: Attachment[],
  footage: SourceFootage,
) =>
  attachments
    .filter((file) => isReference(file, footage))
    .slice(0, MAX_REFERENCE_FILES);

export const projectChangesMarkdown = (changes: ProjectChanges) =>
  [
    "# Planned changes",
    "",
    changes.summary,
    "",
    `- Script: ${changes.scriptNotes ?? "unchanged"}`,
    `- Style: ${changes.styleId ?? "unchanged"}`,
    ...changes.scenes.map(
      ({ sceneNumber, notes }) => `- Scene ${sceneNumber}: ${notes}`,
    ),
  ].join("\n");

export const toProductionChanges = ({
  scriptNotes,
  styleId,
  scenes,
}: ProjectChanges): ProductionChanges => ({
  scriptNotes,
  styleId,
  sceneNotes: scenes.reduce(
    (notes, { sceneNumber, notes: sceneNotes }) =>
      notes.set(sceneNumber, [...(notes.get(sceneNumber) ?? []), sceneNotes]),
    new Map<number, string[]>(),
  ),
});
