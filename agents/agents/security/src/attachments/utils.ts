import type { Attachment } from "@agentjam/sdk";

export const attachmentText = async (file: Attachment, maxBytes: number) => {
  const chunks: Uint8Array[] = [];
  let size = 0;

  if ((file.size ?? 0) > maxBytes) {
    return undefined;
  }

  for await (const chunk of file.stream()) {
    size += chunk.length;

    if (size > maxBytes) {
      return undefined;
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
};
