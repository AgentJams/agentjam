import type { IncomingMessage, ServerResponse } from "node:http";
import { SECRET_PAGE_HEADERS } from "../credentials/constants.js";
import { messagePage } from "../credentials/utils.js";

export const respondWithMessage = (
  response: ServerResponse,
  title: string,
  text: string,
) => {
  response.writeHead(200, SECRET_PAGE_HEADERS).end(messagePage(title, text));
};

export const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
};
