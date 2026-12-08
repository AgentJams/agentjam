import type { Agent } from "@agentjam/sdk";
import type { EventReceiver, HttpRoute } from "./types.js";

export const oauthCallbackRoutes = (
  agent: Pick<Agent, "receiveOAuth">,
  redirectUris: string[],
): HttpRoute[] =>
  [...new Set(redirectUris.map((uri) => new URL(uri).pathname))].map(
    (path) => ({
      path,
      handle: ({ url }) => agent.receiveOAuth(url.pathname + url.search),
    }),
  );

export const webhookRoutes = (
  webhookUrl: string | undefined,
  receive: EventReceiver,
): HttpRoute[] =>
  webhookUrl
    ? [
        {
          path: new URL(webhookUrl).pathname,
          handle: ({ url, headers, body }) =>
            receive(new Request(url, { method: "POST", headers, body })),
        },
      ]
    : [];
