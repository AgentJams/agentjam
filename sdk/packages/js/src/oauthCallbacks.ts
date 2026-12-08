import type { CredentialSource, OAuthConnection } from "./connections.js";
import { choosableOf } from "./connections.js";
import {
  AgentJamError,
  AlreadyConnectedError,
  ConnectionFailedError,
} from "./errors.js";
import type { SourceResponse } from "./events.js";
import { constructFailurePage, constructSuccessPage } from "./pages.js";
import { UnknownStateError } from "./vaults/vault.js";

type CallbackSource = CredentialSource &
  Pick<OAuthConnection, "provider" | "callback"> &
  Partial<Pick<OAuthConnection, "respond">>;

const isCallbackSource = (source: CredentialSource): source is CallbackSource =>
  "callback" in source && typeof source.callback === "function";

const relativeBase = "http://callback.invalid";

/** The provider whose connection minted the callback's `state`, which leads it up to the last `.`. */
const readStateProvider = (url: string | URL) => {
  const state = new URL(url, relativeBase).searchParams.get("state") ?? "";
  const dot = state.lastIndexOf(".");

  return dot === -1 ? undefined : state.slice(0, dot);
};

const getLabel = (connection: CallbackSource) =>
  choosableOf(connection)?.label ?? connection.provider;

/** Finishes an authorization with `connection`, or answers its account chooser, as a page for the human. */
const answer = async (
  connection: CallbackSource,
  url: string | URL,
): Promise<SourceResponse> => {
  const chosen = await connection.respond?.(url);
  if (chosen) return chosen;

  await connection.callback(url);

  return constructSuccessPage(
    `Your ${getLabel(connection)} account is connected, so you can close this tab.`,
  );
};

/**
 * @internal Finishes the OAuth authorization a callback answers, or answers the account chooser it opens, with the
 * connection among `sources` that started it, trying each of the state's provider in turn.
 */
export const receiveOAuthCallback = async (
  sources: CredentialSource[],
  request: Request | string | URL,
): Promise<SourceResponse> => {
  const url = request instanceof Request ? request.url : request;
  const provider = readStateProvider(url);
  const candidates = sources
    .filter(isCallbackSource)
    .filter((connection) => connection.provider === provider);

  for (const connection of candidates) {
    try {
      return await answer(connection, url);
    } catch (error) {
      if (error instanceof UnknownStateError) continue;
      if (error instanceof AlreadyConnectedError) {
        return constructSuccessPage(
          `Your ${getLabel(connection)} account is already connected, so you can close this tab.`,
        );
      }

      if (error instanceof ConnectionFailedError) {
        return constructFailurePage(error.message, error.url);
      }

      if (error instanceof AgentJamError) {
        return constructFailurePage(error.message);
      }

      throw error;
    }
  }

  return constructFailurePage(new UnknownStateError().message);
};
