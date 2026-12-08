import type { SourceRequest, SourceResponse } from "@agentjam/sdk";

export interface HttpRequest {
  url: URL;
  headers: Headers;
  body: string;
}

export interface HttpRoute {
  path: string;
  handle: (request: HttpRequest) => Promise<SourceResponse>;
}

export type EventReceiver = (request: SourceRequest) => Promise<SourceResponse>;
