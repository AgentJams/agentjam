import { Buffer } from "node:buffer";
import type { AdapterHandlers, Agent } from "../agent.js";
import { AgentJamError } from "../errors.js";
import type { Judge, ScreenSettings } from "../screening.js";
import type { IncomingTask } from "../tasks/incoming.js";
import { currentTask } from "../tasks/incoming.js";
import { pickTools } from "../tools/network.js";
import type {
  NetworkTool,
  ToolCallOptions,
  ToolName,
} from "../tools/shared.js";
import type { Attachment, IncomingMessage, RemoteFile } from "../types.js";

const mebibyte = 1024 * 1024;

export const maxShownFiles = 20;

export const maxShownBytes = 20 * mebibyte;

// WARNING: Anthropic refuses images over 5 MiB once base64-encoded, which grows them by a third.
export const maxImageBytes = 3.75 * mebibyte;

export const maxDocumentBytes = 10 * mebibyte;

export const maxTextBytes = 100 * 1024;

const imageTypes = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

const textTypes = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/csv",
]);

const textSuffixes = ["+json", "+xml", "+yaml"];

type ImageType = (typeof imageTypes)[number];

/** A file the model may be shown, read only as far as showing it takes. */
export type ShownFile = File | RemoteFile;

/** A provider-neutral piece of what the model sees, which each adapter maps to its SDK's content format. */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; name: string; mimeType: ImageType; data: string }
  | {
      type: "document";
      name: string;
      mimeType: "application/pdf";
      data: string;
    };

/** What the model sees of a task, message or tool result: its text, then the parts its files convert to. */
export type ModelContent = { text: string; files: ContentPart[] };

/** A conversation turn from the receiving agent's point of view, where the sender is the user. */
export type Turn = {
  role: "user" | "assistant";
  text: string;
};

type Showable =
  | { type: "image"; mimeType: ImageType }
  | { type: "document"; mimeType: "application/pdf" }
  | { type: "text" };

const isImageType = (mimeType: string): mimeType is ImageType =>
  imageTypes.some((imageType) => imageType === mimeType);

const isTextType = (mimeType: string) =>
  mimeType.startsWith("text/") ||
  textTypes.has(mimeType) ||
  textSuffixes.some((suffix) => mimeType.endsWith(suffix));

const getMimeType = (file: ShownFile) =>
  file instanceof File ? file.type : (file.mimeType ?? "");

const classifyFile = (file: ShownFile): Showable | undefined => {
  const mimeType = getMimeType(file).split(";")[0]!.trim().toLowerCase();

  if (isImageType(mimeType)) return { type: "image", mimeType };
  if (mimeType === "application/pdf") return { type: "document", mimeType };
  if (isTextType(mimeType)) return { type: "text" };

  return undefined;
};

/** How many of the call's bytes showing the file takes, or undefined if it's over its type's cap or of unknown size. */
const measureFile = ({ size }: ShownFile, kind: Showable) => {
  switch (kind.type) {
    case "image":
      return size !== undefined && size <= maxImageBytes ? size : undefined;

    case "document":
      return size !== undefined && size <= maxDocumentBytes ? size : undefined;

    case "text":
      return Math.min(size ?? maxTextBytes, maxTextBytes);

    default: {
      const unknown: never = kind;
      throw new AgentJamError(`Unknown file kind: ${String(unknown)}`);
    }
  }
};

const describeFile = (file: ShownFile) => {
  const size = file.size === undefined ? "unknown size" : `${file.size} bytes`;

  return `File "${file.name}" (${getMimeType(file) || "unknown type"}, ${size})`;
};

const readPrefix = async (file: ShownFile, limit: number) => {
  if (file instanceof File) {
    return Buffer.from(await file.slice(0, limit).arrayBuffer());
  }

  const pieces: Uint8Array[] = [];
  let length = 0;
  for await (const piece of file.stream()) {
    pieces.push(piece);
    length += piece.byteLength;
    if (length >= limit) break;
  }

  return Buffer.concat(pieces).subarray(0, limit);
};

const readText = async (file: ShownFile) => {
  const prefix = await readPrefix(file, maxTextBytes + 1);
  const text = prefix.subarray(0, maxTextBytes).toString("utf8");

  if (prefix.byteLength <= maxTextBytes) return text;

  const total = file.size === undefined ? "" : ` of ${file.size}`;

  return `${text}\n[Truncated to the first ${maxTextBytes}${total} bytes]`;
};

const showFile = async (
  file: ShownFile,
  kind: Showable,
  bytes: number,
): Promise<ContentPart[]> => {
  switch (kind.type) {
    case "image":
    case "document": {
      const data = (await readPrefix(file, bytes)).toString("base64");

      return [
        { type: "text", text: `${describeFile(file)}:` },
        { ...kind, name: file.name, data },
      ];
    }

    case "text":
      return [
        {
          type: "text",
          text: `${describeFile(file)}:\n${await readText(file)}`,
        },
      ];

    default: {
      const unknown: never = kind;
      throw new AgentJamError(`Unknown file kind: ${String(unknown)}`);
    }
  }
};

/**
 * Converts the files of one model call into content parts, in order. Images and PDFs become image and
 * document parts, text files are inlined, and the rest, or any past the caps, are only described.
 */
export const convertFiles = async (
  files: ShownFile[],
): Promise<ContentPart[]> => {
  const parts: ContentPart[] = [];
  let shownFiles = 0;
  let shownBytes = 0;

  for (const file of files) {
    const kind = classifyFile(file);
    const bytes = kind && measureFile(file, kind);
    const isShown =
      kind !== undefined &&
      bytes !== undefined &&
      shownFiles < maxShownFiles &&
      shownBytes + bytes <= maxShownBytes;

    if (!isShown) {
      parts.push({
        type: "text",
        text: `${describeFile(file)} is attached but can't be shown.`,
      });

      continue;
    }

    parts.push(...(await showFile(file, kind, bytes)));
    shownFiles += 1;
    shownBytes += bytes;
  }

  return parts;
};

export const constructModelContent = async (source: {
  text: string;
  attachments: Attachment[];
}): Promise<ModelContent> => ({
  text: source.text,
  files: await convertFiles(source.attachments),
});

/** Builds what the model sees of a task: its text, structured input, its files' ids and a recap of the task it follows up on. */
export const constructTaskContent = ({
  text,
  input,
  previous,
  attachments,
}: Pick<IncomingTask, "text" | "input" | "previous" | "attachments">) => {
  const files = attachments.map(({ id, name }) => ({ fileId: id, name }));
  const sections = [
    text,
    ...(input ? [`Input: ${JSON.stringify(input)}`] : []),
    ...(files.length > 0
      ? [`The task's files, which you can attach: ${JSON.stringify(files)}`]
      : []),
    ...(previous
      ? [
          `This task follows up on task ${previous.id}, which you ran for ${previous.requester}. Its recap: ${JSON.stringify(previous)}`,
        ]
      : []),
  ];

  return constructModelContent({ text: sections.join("\n\n"), attachments });
};

/**
 * Maps the earlier turns of a message's conversation, which keep no files, from the receiver's point of view,
 * after a recap of the task the message is about.
 */
export const toHistory = ({
  from,
  history,
  task,
  taskId,
  steer,
}: IncomingMessage): Turn[] => [
  ...(task
    ? [
        {
          role: "user" as const,
          text: `This conversation is about task ${task.id}, which you ran for ${task.requester}. Its recap: ${JSON.stringify(task)}`,
        },
      ]
    : []),
  ...history.map((turn): Turn => ({
    role: turn.from === from ? "user" : "assistant",
    text: turn.text,
  })),
  ...(steer
    ? [
        {
          role: "user" as const,
          text: `The next message asks to change task ${taskId} while it runs, which the work in progress can't take, so answer it and say the change may need a follow-up once the task ends.`,
        },
      ]
    : []),
];

export const toDataUrl = ({
  mimeType,
  data,
}: Exclude<ContentPart, { type: "text" }>) => `data:${mimeType};base64,${data}`;

export const executeTool = async (
  tool: NetworkTool,
  input: unknown,
  options?: ToolCallOptions,
): Promise<ModelContent> => {
  const { text, files } = await tool.execute(input, options);

  return { text, files: await convertFiles(files) };
};

/** Publishes a tool call to the current task as a working update keyed by the call's id. */
export const reportToolCall = (callId: string, toolName: string) =>
  currentTask()?.update(`Calling ${toolName}`, {
    status: "working",
    key: callId,
  });

/** Settles the update `reportToolCall()` published for a call once the call returns or fails. */
export const reportToolOutcome = (
  callId: string,
  toolName: string,
  failed: boolean,
) =>
  currentTask()?.update(failed ? `${toolName} failed` : `Called ${toolName}`, {
    status: failed ? "failed" : "completed",
    key: callId,
  });

export const getNetworkTools = (agent: Agent, pick?: ToolName[]) =>
  pick ? pickTools(agent.tools, pick) : agent.tools;

/** An adapter's `screen` option: `true` to screen proposals with the adapter's own model, or settings that can name a cheaper `model`. */
export type AdapterScreen<Model> =
  | boolean
  | (ScreenSettings & {
      /** The model to screen with. Defaults to the adapter's own. */
      model?: Model | undefined;
    });

type ScreenDefaults<Model> = {
  model: Model;
  instructions: string | undefined;
  judgeWith: (model: Model) => Judge;
};

/** Builds the `screen` an adapter spreads into its handlers, adding the adapter's instructions to the screen's own. */
export const constructAdapterScreen = <Model>(
  option: AdapterScreen<Model> | undefined,
  { model, instructions, judgeWith }: ScreenDefaults<Model>,
): Pick<AdapterHandlers, "screen"> => {
  if (!option) return {};

  const {
    model: chosen = model,
    instructions: rules,
    ...settings
  } = option === true ? {} : option;
  const joined = [instructions, rules].filter(Boolean).join("\n\n");

  return {
    screen: {
      ...settings,
      ...(joined && { instructions: joined }),
      judge: judgeWith(chosen),
    },
  };
};
