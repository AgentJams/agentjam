import type { SourceRequest, SourceResponse } from "@agentjam/sdk";
import type { IncomingMessage, ServerResponse } from "node:http";

export type WebhookHandler = (
  request: SourceRequest,
) => Promise<SourceResponse>;

export type PageHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) => Promise<void>;
