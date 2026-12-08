import { AgentJamError } from "./errors.js";

/** A provider's OAuth 2.0 endpoints, plus extra `params` for its authorization URL. */
export type OAuthEndpoints = {
  /** The URL where the human grants access. */
  authorize: string;
  /** The URL that exchanges codes and refresh tokens for access tokens. */
  token: string;
  /** The URL that revokes a token, if the provider has one. */
  revoke?: string;
  /** Extra query parameters for the authorization URL. */
  params?: Record<string, string>;
};

/** An access token, with the refresh token that renews it if the provider issued one. */
export type Tokens = {
  accessToken: string;
  refreshToken?: string;
  /** When the access token expires, in milliseconds since the epoch. */
  expiresAt?: number;
};

/** The client credentials the provider issued to the executor. */
export type OAuthClient = { clientId: string; clientSecret: string };

/** A token endpoint's JSON response, as the provider sent it. */
export type TokenResponse = Record<string, unknown>;

/** Why the provider refused a token request. */
export type TokenError = {
  /** The provider's error code, such as `invalid_grant`. */
  code: string;
  /** The provider's explanation, if it sent one. */
  description?: string;
};

/** The account a grant connects, such as a Slack workspace, which several humans can connect. */
export type Account = {
  /** The account's id with the provider, such as a workspace id or an email. */
  id: string;
  /** The provider's id for the person who authorized, when several people can connect the same account. */
  subject?: string;
  /** A name for the account a human would recognize. */
  name?: string;
  /** Whatever else the provider's profile reads from the token response, such as a bot's user id. */
  details?: Record<string, unknown>;
};

/** An account that lost access with the provider, such as a Slack workspace that uninstalled the app. */
export type AccountRevocation = {
  /** The account's id with the provider. */
  id: string;
  /** The person whose access ended, or undefined when it ended for everyone who connected the account. */
  subject?: string;
  /** Why access ended, shown to the requesters whose tasks and schedules it ends. */
  reason: string;
};

/** The tokens a token response issued. */
export type ParsedTokens = {
  /** The tokens issued, keyed by name. A provider that issues one token names it `default`. */
  tokens: Record<string, Tokens>;
  /** The scopes granted to each token. A token left out is granted every scope requested for it. */
  scopes?: Record<string, string[]>;
  /** The account the tokens are for, if the response says. */
  account?: Account;
};

/**
 * How to run a provider's OAuth 2.0 flow. Each platform's preset, such as `githubConnection()`, runs its own, and
 * `constructStandardProfile()` builds one for any provider that follows the standard, which a spread can adjust.
 */
export type OAuthProfile = {
  endpoints: OAuthEndpoints;
  /** Whether authorizations send a PKCE challenge and code exchanges its verifier. */
  pkce: boolean;
  /** The token that list-form scopes are requested for, and that `credentials()` returns unless told another. */
  defaultToken: string;
  /** The tokens every human who connects the same account shares, which are revoked only once none of them uses the account. */
  sharedTokens: string[];
  /** Invariant: maps a scope to every scope it implies, including the ones its implied scopes imply. */
  impliedScopes: Record<string, string[]>;
  /** The token error codes that mean the human revoked access or the grant expired. */
  lostGrantErrors: string[];
  /** Returns the authorization URL's query parameters that request each token's `scopes`, plus any the provider needs. */
  constructAuthorizeParams: (
    scopes: Record<string, string[]>,
  ) => Record<string, string>;
  /**
   * Returns the authorization URL's extra query parameters for a link that connects one particular account, which
   * let the human pick it and suggest `loginHint`, such as `prompt=select_account`, for providers with several accounts.
   */
  constructAccountParams?: (loginHint?: string) => Record<string, string>;
  /** Reads the tokens out of a successful token response, keeping `previous` values the response leaves out. */
  parseTokens: (
    body: TokenResponse,
    previous?: Record<string, Tokens>,
  ) => ParsedTokens;
  /** Returns why the provider refused a token request, or undefined if it succeeded. */
  readError: (
    response: Response,
    body: TokenResponse,
  ) => TokenError | undefined;
  /** Asks the provider which account `tokens` reach after a code exchange, given the account its response `named`, if any. */
  fetchAccount?: (tokens: Tokens, named?: Account) => Promise<Account>;
  /** Revokes one of a grant's tokens, and throws if the provider refuses. Resolves without revoking when the provider can't. */
  revokeTokens: (tokens: Tokens, client: OAuthClient) => Promise<void>;
  /** Returns where a human who already connected changes what the executor reaches, such as which repositories, for providers with such a page. */
  constructAccessUrl?: (client: OAuthClient) => string;
};

/** The name of the only token a standard provider issues. */
export const defaultToken = "default";

export const postForm = (
  url: string,
  form: Record<string, string>,
  headers: Record<string, string> = {},
) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });

const readString = (body: TokenResponse, key: string) => {
  const value = body[key];

  return typeof value === "string" ? value : undefined;
};

const readNumber = (body: TokenResponse, key: string) => {
  const value = body[key];

  return typeof value === "number" ? value : undefined;
};

export const parseScopes = (scope: string) =>
  scope.split(/[\s,]+/).filter(Boolean);

/** Reads the claims of the ID token a token endpoint sent straight back, which needs no verifying since it came over TLS. */
export const readIdTokenClaims = ({ id_token: idToken }: TokenResponse) => {
  if (typeof idToken !== "string") return undefined;

  const [, payload = ""] = idToken.split(".");

  return JSON.parse(
    Buffer.from(payload, "base64url").toString(),
  ) as TokenResponse;
};

/**
 * Reads an access token, its refresh token and its expiry from a token response's standard fields, such as
 * `access_token`. Custom profiles reuse it for each token a response nests, such as Slack's user token.
 *
 * @param body The token response, or the object nested in it that holds one token.
 * @param previous The token's earlier values, whose refresh token is kept when the response leaves it out.
 * @returns The token.
 * @throws {AgentJamError} If the response has no access token.
 */
export const parseStandardToken = (
  body: TokenResponse,
  previous?: Tokens,
): Tokens => {
  const accessToken = readString(body, "access_token");
  if (!accessToken) {
    throw new AgentJamError(
      "The provider's token response has no access_token",
    );
  }

  const refreshToken =
    readString(body, "refresh_token") ?? previous?.refreshToken;
  const expiresIn = readNumber(body, "expires_in");

  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresIn === undefined
      ? {}
      : { expiresAt: Date.now() + expiresIn * 1000 }),
  };
};

const parseStandardTokens = (
  body: TokenResponse,
  previous?: Record<string, Tokens>,
): ParsedTokens => {
  const scope = readString(body, "scope");

  return {
    tokens: {
      [defaultToken]: parseStandardToken(body, previous?.[defaultToken]),
    },
    ...(scope === undefined
      ? {}
      : { scopes: { [defaultToken]: parseScopes(scope) } }),
  };
};

// WARNING: some providers, such as GitHub, answer a refused token request with a successful status.
const readStandardError = (
  response: Response,
  body: TokenResponse,
): TokenError | undefined => {
  const code = readString(body, "error");
  if (response.ok && code === undefined) return undefined;

  const description = readString(body, "error_description");

  return {
    code: code ?? `status ${response.status}`,
    ...(description === undefined ? {} : { description }),
  };
};

/**
 * Builds the profile of a provider that follows the OAuth 2.0 standard, with PKCE, space-separated scopes and
 * RFC 7009 revocation. Spread it to adjust a hook, such as `{ ...constructStandardProfile(endpoints), pkce: false }`.
 *
 * @param endpoints The provider's endpoints.
 * @returns The provider's profile.
 */
export const constructStandardProfile = (
  endpoints: OAuthEndpoints,
): OAuthProfile => ({
  endpoints,
  pkce: true,
  defaultToken,
  sharedTokens: [],
  impliedScopes: {},
  lostGrantErrors: ["invalid_grant"],
  constructAuthorizeParams: (scopes) => ({
    ...endpoints.params,
    scope: (scopes[defaultToken] ?? []).join(" "),
  }),
  parseTokens: parseStandardTokens,
  readError: readStandardError,
  revokeTokens: async ({ accessToken, refreshToken }) => {
    if (endpoints.revoke === undefined) return;

    const response = await postForm(endpoints.revoke, {
      token: refreshToken ?? accessToken,
    });
    if (!response.ok) {
      throw new AgentJamError(
        `The provider refused to revoke the grant (status ${response.status})`,
      );
    }
  },
});
