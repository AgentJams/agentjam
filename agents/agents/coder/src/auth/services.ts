import type { Agent } from "@agentjam/sdk";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { SECRET_PAGES_PATH } from "../credentials/constants.js";
import { GITHUB_WEBHOOK_PATH } from "../github/constants.js";
import type { PageHandler, WebhookHandler } from "./types.js";
import { readBody, respondWithMessage } from "./utils.js";

/**
 * Serves the GitHub App's callback URL, where GitHub sends the requester's human after they
 * install the app, authorize it, or change which repositories an installation can access, its
 * webhook URL, where GitHub delivers the events of every installation, and the secret form.
 *
 * Postcondition: the returned server listens on `port`, finishing the agent's authorizations on
 * the callback path of `redirectUri`, handing webhook deliveries on `GITHUB_WEBHOOK_PATH` to
 * `onWebhook` when given, handing requests under `SECRET_PAGES_PATH` to `onSecretPage` when
 * given, and returning 404 for every other path.
 *
 * @param agent The connected agent, whose GitHub connection finishes the authorizations.
 * @param redirectUri The callback URL registered with the GitHub App.
 * @param port The port to listen on.
 * @param onWebhook Answers the GitHub App's webhook deliveries.
 * @param onSecretPage Serves the secret form's pages.
 * @return The listening server.
 */
export const serveGitHubPages = (
  agent: Pick<Agent, "receiveOAuth">,
  redirectUri: string,
  port: number,
  onWebhook?: WebhookHandler,
  onSecretPage?: PageHandler,
) => {
  const callbackPath = new URL(redirectUri).pathname;

  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", redirectUri);

    if (
      onWebhook &&
      url.pathname === GITHUB_WEBHOOK_PATH &&
      request.method === "POST"
    ) {
      try {
        const { status, headers, body } = await onWebhook({
          headers: request.headers,
          body: await readBody(request),
        });

        response.writeHead(status, headers).end(body);
      } catch (error) {
        console.error("Couldn't handle a GitHub webhook delivery:", error);
        response.writeHead(500).end();
      }

      return;
    }

    if (onSecretPage && url.pathname.startsWith(`${SECRET_PAGES_PATH}/`)) {
      await onSecretPage(request, response, url);

      return;
    }

    if (url.pathname !== callbackPath) {
      response.writeHead(404).end();

      return;
    }

    const setupAction = url.searchParams.get("setup_action");

    if (setupAction !== null && !url.searchParams.has("state")) {
      respondWithMessage(
        response,
        "Repository access updated",
        "Go back to your agent and reply to its message so it can continue.",
      );

      return;
    }

    if (setupAction === "request" && !url.searchParams.has("code")) {
      respondWithMessage(
        response,
        "Waiting for approval",
        "GitHub asked the organization's owners to approve the app. Once they approve it, open the same link again to finish connecting.",
      );

      return;
    }

    try {
      const { status, headers, body } = await agent.receiveOAuth(url);

      response.writeHead(status, headers).end(body);
    } catch (error) {
      console.error("Couldn't finish a GitHub authorization:", error);
      response.writeHead(500).end();
    }
  };

  return createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      console.error("Couldn't answer a request:", error);
      response.destroy();
    });
  }).listen(port);
};
