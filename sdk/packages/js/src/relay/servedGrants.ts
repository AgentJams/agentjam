import { AccessRequiredError, ConnectionRevokedError } from "../errors.js";
import type { AccountRevocation, Tokens } from "../providers.js";
import { UnknownStateError } from "../vaults/vault.js";
import { refusalHeader } from "./credentials.js";
import type {
  IssuedGrant,
  LinkAuthorization,
  OAuthChannel,
  OAuthHolder,
  ScopeRequest,
} from "./grants.js";

/** What a served relay answers a request to its grant API or credential proxy with. */
export type GrantReply = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

/** The routes of a grant API or credential proxy, by method and path. */
type GrantRoutes = Record<
  string,
  (
    channel: OAuthChannel,
    body: unknown,
    query: URLSearchParams,
  ) => Promise<unknown>
>;

type LinkState = { provider: string; state: string };

class StaleVersionError extends Error {}

/** Answers a route with `handle`, reading its JSON body as `Body`, as the relay's other routes read theirs. */
const defineRoute =
  <Body>(
    handle: (
      channel: OAuthChannel,
      body: Body,
      query: URLSearchParams,
    ) => Promise<unknown>,
  ): GrantRoutes[string] =>
  (channel, body, query) =>
    handle(channel, body as Body, query);

const holderOf = ({ requester, id, provider }: OAuthHolder) => ({
  requester,
  id,
  provider,
});

const scopesOf = ({ requested, impliedScopes }: ScopeRequest) => ({
  requested,
  impliedScopes,
});

const describeError = (error: unknown) => {
  if (error instanceof ConnectionRevokedError) return error.reason;
  if (error instanceof AccessRequiredError) return error.reason;

  return error instanceof Error ? error.message : String(error);
};

/** The body a failed request answers with, whose message the client wraps in the error it raises again. */
const failureOf = (error: unknown) => ({
  error: { message: describeError(error) },
});

const statusOf = (error: unknown) => {
  if (error instanceof UnknownStateError) return 404;
  if (error instanceof ConnectionRevokedError) return 404;
  if (error instanceof AccessRequiredError) return 409;

  return error instanceof StaleVersionError ? 409 : 400;
};

const refusalOf = (error: unknown) => {
  if (error instanceof ConnectionRevokedError) return "grant_closed";

  return error instanceof AccessRequiredError ? "access_required" : undefined;
};

const apiRoutes: GrantRoutes = {
  "POST authorize": defineRoute<OAuthHolder & ScopeRequest>((channel, body) =>
    channel.authorize(holderOf(body), scopesOf(body)),
  ),
  "POST accounts": defineRoute<OAuthHolder>((channel, body) =>
    channel.listAccounts(holderOf(body)),
  ),
  "POST pin": defineRoute<OAuthHolder & ScopeRequest & { account: string }>(
    (channel, body) =>
      channel.pin(holderOf(body), body.account, scopesOf(body)),
  ),
  "POST authorizations": defineRoute<LinkAuthorization>((channel, body) =>
    channel.storeLink(body),
  ),
  "POST authorizations/consume": defineRoute<LinkState>(
    (channel, { provider, state }) => channel.consumeLink(provider, state),
  ),
  "POST authorizations/deny": defineRoute<LinkState>(
    (channel, { provider, state }) => channel.denyLink(provider, state),
  ),
  "POST authorizations/abandoned": defineRoute<LinkState>(
    (channel, { provider, state }) => channel.abandonLink(provider, state),
  ),
  "POST grants": defineRoute<IssuedGrant>((channel, body) =>
    channel.storeGrant(body),
  ),
  "POST grants/refreshed": defineRoute<
    OAuthHolder & { version: number; tokens: Record<string, Tokens> }
  >(async (channel, body) => {
    const stored = await channel.storeRefreshed(
      holderOf(body),
      body.version,
      body.tokens,
    );
    if (!stored) throw new StaleVersionError("A newer refresh was stored");

    return null;
  }),
  "POST grants/abandoned": defineRoute<OAuthHolder & { version: number }>(
    async (channel, body) => {
      await channel.abandonLease(holderOf(body), body.version);

      return null;
    },
  ),
  "POST grants/lost": defineRoute<OAuthHolder & { reason: string }>(
    (channel, body) => channel.reportLost(holderOf(body), body.reason),
  ),
  "POST grants/account": defineRoute<OAuthHolder>((channel, body) =>
    channel.readAccount(holderOf(body)),
  ),
  "POST accounts/revoke": defineRoute<AccountRevocation & { provider: string }>(
    async (channel, { provider, ...revocation }) => ({
      revoked: await channel.revokeAccount(provider, revocation),
    }),
  ),
  "GET holders": defineRoute((channel, _body, query) =>
    channel.listHolders(query.get("provider") ?? ""),
  ),
};

const proxyRoutes: GrantRoutes = {
  "POST token": defineRoute<OAuthHolder & { token: string }>((channel, body) =>
    channel.leaseToken(holderOf(body), body.token),
  ),
  "POST release": defineRoute<OAuthHolder>((channel, body) =>
    channel.release(holderOf(body)),
  ),
  "POST revoke": defineRoute<{
    provider: string;
    principal: string;
    account?: string;
  }>((channel, { provider, principal, account }) =>
    channel.revoke(provider, principal, account),
  ),
};

const missingRoute = (route: string): GrantReply => ({
  status: 404,
  body: failureOf(new Error(`No grant route ${route}`)),
});

/**
 * Answers a request to the grant API a relay serves `channel` at, as the network's API answers it: with the result
 * as `data`, or the status that names why the request failed.
 */
export const answerGrantApi = async (
  channel: OAuthChannel,
  route: string,
  body: unknown,
  query: URLSearchParams,
): Promise<GrantReply> => {
  const handle = apiRoutes[route];
  if (!handle) return missingRoute(route);

  try {
    return { status: 200, body: { data: await handle(channel, body, query) } };
  } catch (error) {
    return { status: statusOf(error), body: failureOf(error) };
  }
};

/** Answers a request to the credential proxy a relay serves `channel` at, refusing in the header the network names its reason in. */
export const answerGrantProxy = async (
  channel: OAuthChannel,
  route: string,
  body: unknown,
): Promise<GrantReply> => {
  const handle = proxyRoutes[route];
  if (!handle) return missingRoute(route);

  try {
    return {
      status: 200,
      body: await handle(channel, body, new URLSearchParams()),
    };
  } catch (error) {
    const refusal = refusalOf(error);
    if (!refusal) return { status: 400, body: failureOf(error) };

    return {
      status: 403,
      body: failureOf(error),
      headers: { [refusalHeader]: refusal },
    };
  }
};
