import { AgentDeclinedError, type Attachment } from "@agentjam/sdk";
import type { TextStreamPart, ToolSet } from "ai";
import type { MailProvider, MailSearch } from "../mail/types.js";
import {
  TEXT_FILE_EXTENSIONS,
  TEXT_MIME_TYPES,
  TOOL_STREAM_PARTS,
} from "./constants.js";

export const answering = async (work: () => Promise<unknown>) => {
  try {
    return JSON.stringify(await work());
  } catch (error) {
    if (error instanceof AgentDeclinedError) {
      return `Refused: ${error.message}`;
    }

    throw error;
  }
};

export const providerSearch = (
  provider: MailProvider,
  { query, folder }: MailSearch,
): MailSearch => {
  if (provider === "gmail" && folder !== undefined) {
    throw new AgentDeclinedError(
      'Gmail takes no "folder". Name the folder in the query instead, such as in:inbox or in:trash',
    );
  }

  return { query, folder };
};

export const querySyntax = (provider: MailProvider) =>
  provider === "gmail"
    ? "Gmail's search operators, such as `from:news@example.com older_than:1y` or " +
      "`label:receipts before:2025/01/01`. Like Gmail's search box it leaves out the trash and spam unless " +
      "the query names them"
    : "Outlook's KQL, such as `from:news@example.com received<2025-01-01` or " +
      '`subject:invoice hasAttachments:true`. Set "folder" to search one folder, such as inbox, and ' +
      "leave it out to search every folder, the deleted items included. Outlook returns at most 1,000 matches";

export const sentMailSearch = (provider: MailProvider) => {
  switch (provider) {
    case "gmail":
      return "`in:sent` in a Gmail query";

    case "outlook":
      return 'the "sentitems" folder in Outlook';

    default: {
      const unknown: never = provider;
      throw new Error(`Unknown provider: ${String(unknown)}`);
    }
  }
};

export const isTextFile = ({ name, mimeType = "" }: Attachment) =>
  mimeType.startsWith("text/") ||
  TEXT_MIME_TYPES.includes(mimeType) ||
  TEXT_FILE_EXTENSIONS.some((extension) =>
    name.toLowerCase().endsWith(extension),
  );

export async function* withoutToolCalls<Tools extends ToolSet>(
  stream: AsyncIterable<TextStreamPart<Tools>>,
) {
  for await (const part of stream) {
    if (!TOOL_STREAM_PARTS.has(part.type)) yield part;
  }
}
