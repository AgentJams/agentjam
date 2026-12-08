import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type BackoffTiming, computeBackoff } from "./backoff.js";
import type { Chooser } from "./chooser.js";
import {
  answerChooser,
  constructChooserKey,
  resolveAccount,
} from "./chooser.js";
import {
  AgentJamError,
  ConnectionFailedError,
  describeError,
} from "./errors.js";
import type { SourceResponse } from "./events.js";
import type {
  Account,
  AccountRevocation,
  OAuthEndpoints,
  OAuthProfile,
  TokenError,
  TokenResponse,
  Tokens,
} from "./providers.js";
import {
  constructStandardProfile,
  defaultToken,
  postForm,
} from "./providers.js";
import type { ConnectionScopes, SkillConnection } from "./types.js";
import {
  RemoteGrantVault,
  type Revocation,
  VaultBinding,
  type VaultLink,
} from "./vaults/remote.js";
import type {
  ConnectionEvent,
  ConnectionGrant,
  ConnectionHolder,
  GrantVault,
  ListedAccount,
  PendingAuthorization,
  Relink,
  VaultHooks,
} from "./vaults/vault.js";
import { LostGrantError } from "./vaults/vault.js";

export type {
  ConnectionEvent,
  ConnectionGrant,
  ConnectionHolder,
  ListedAccount,
} from "./vaults/vault.js";

/**
 * Returns how to run the connection's OAuth flow: its `profile` as given, or its `endpoints` as a standard provider.
 *
 * @param options The connection's `endpoints` or `profile`.
 * @returns The provider's profile.
 * @throws {AgentJamError} If the connection passes both `endpoints` and a `profile`, or neither.
 */
const resolveProfile = ({ endpoints, profile }: OAuthConnectionOptions) => {
  if (profile && !endpoints) return profile;
  if (endpoints && !profile) return constructStandardProfile(endpoints);

  throw new AgentJamError(
    "oauthConnection() takes either endpoints or a profile",
  );
};

export const constructScopeRecord = (
  scopes: ConnectionScopes,
  token = defaultToken,
): Record<string, string[]> =>
  Array.isArray(scopes)
    ? { [token]: [...scopes] }
    : Object.fromEntries(
        Object.entries(scopes).map(([name, granted]) => [name, [...granted]]),
      );

/** What a source knows about the proposal it authorizes, which decides the account the proposal's work uses. */
export type AuthorizeRequest = {
  /** The proposal's input, which the connection's `select` reads an account from. */
  input?: unknown;
  /** The id or address of the account to use, which overrides the one `select` reads. */
  account?: string;
  /** Another task or schedule of the same human whose account to use, such as the task that set up a background job. */
  pinTo?: ConnectionHolder;
};

/** What a connection's `select` reads the account to use from. */
export type AccountSelection = { input: unknown };

/**
 * Gives an executor access to a human's accounts with `provider`. Each human can connect several, and each task
 * or schedule is pinned to one of them, which every agent's tasks for that human can share. `oauthConnection()`
 * builds one, and a credential vault can implement it instead.
 */
export interface CredentialSource<
  Token extends string = string,
> extends SkillConnection {
  /**
   * Pins `grant` to one of the principal's accounts, or returns where they connect or choose one: the account
   * `request` names, else their only account that covers the scopes, else a chooser or a consent link.
   */
  authorize(
    grant: ConnectionGrant,
    request?: AuthorizeRequest,
  ): Promise<string | undefined>;
  /** Returns where the principal changes what their account lets `grant` reach, such as which repositories, once a running task lacks access. */
  constructAccessUrl?(grant: ConnectionGrant): Promise<string>;
  /** Returns a current access token for `holder`, the one named `name` if given, and throws `ConnectionRevokedError` once access is lost. */
  token(holder: ConnectionHolder, name?: Token): Promise<string>;
  /** Returns the account `holder` uses, if the source knows it, and throws `ConnectionRevokedError` once access is lost. */
  account?(holder: ConnectionHolder): Promise<Account | undefined>;
  /** Ends every grant of the account that `revocation` names without calling the provider, which already ended access. */
  revokeAccount?(revocation: AccountRevocation): Promise<void>;
  /** Stops `holder` from using the principal's account once its task or schedule ended. */
  release(holder: ConnectionHolder): Promise<void>;
  /** Pins `to` to the account `from` uses, if any, so the subscription a completed task starts keeps the task's account. */
  handOver?(from: ConnectionHolder, to: ConnectionHolder): Promise<void>;
  /** Lists every task and schedule holding a grant, so work outside a task, such as a mailbox listener, can reach each account. */
  listGrants?(): Promise<ConnectionGrant[]>;
  /** Calls `listener` on every event, until the returned function is called. */
  watch(listener: (event: ConnectionEvent) => void): () => void;
  /** Set when the source revokes a grant once no task or schedule uses it, so a grant made ahead of a schedule's runs doesn't last until them. */
  readonly revokeOnEnd?: boolean;
}

/** The settings every OAuth connection takes, whichever flow its provider runs. */
export type OAuthSettings<Token extends string = string> =
  SkillConnection<Token> & {
    /** The OAuth client id the provider issued to the executor. */
    clientId: string;
    /** The OAuth client secret the provider issued to the executor. */
    clientSecret: string;
    /** The executor's callback URL registered with the provider, which passes each request to `agent.receiveOAuth()`, or to `callback()` on a custom server. */
    redirectUri: string;
    /**
     * Where a human who already connected changes what the executor reaches, which `task.requireAccess()` links to.
     * Defaults to the provider's own page for it, such as a GitHub App's installation page, or else a fresh consent link.
     */
    accessUrl?: string;
    /** Revokes access with the provider once no task or schedule uses a grant, instead of keeping it for later ones. Defaults to false. */
    revokeOnEnd?: boolean;
    /** Reads the id or address of the account a proposal uses, such as its `account` input, which skips the chooser. */
    select?: (selection: AccountSelection) => string | undefined;
    /** The provider's name on the pages the human sees, such as "Google" in "Connect another Google account". Defaults to `provider`. */
    label?: string;
    /**
     * An inline `<svg>` drawn beside the provider's buttons on the account chooser, such as its logo. The page
     * includes it as is, so never build it from untrusted input. Platform presets default to their provider's logo.
     */
    icon?: string;
  };

/** Options for `oauthConnection()`, which runs the provider's flow from either its `endpoints` or a `profile`. */
export type OAuthConnectionOptions<Token extends string = string> =
  OAuthSettings<Token> &
    (
      | {
          /** The provider's OAuth endpoints, which treat it as a standard OAuth 2.0 provider. */
          endpoints: OAuthEndpoints;
          profile?: never;
        }
      | {
          /** How to run the provider's flow, for providers that depart from the standard. */
          profile: OAuthProfile;
          endpoints?: never;
        }
    );

/**
 * Options every platform's connection preset takes, such as `githubConnection()`. Each of `clientId`, `clientSecret`
 * and `redirectUri` left out is read from the platform's environment variable, such as `GITHUB_CLIENT_ID`.
 */
export type OAuthPresetOptions = Omit<
  OAuthSettings,
  "provider" | "scopes" | "clientId" | "clientSecret" | "redirectUri"
> &
  Partial<Pick<OAuthSettings, "clientId" | "clientSecret" | "redirectUri">>;

/** An OAuth 2.0 connection whose flow the executor runs itself, whose tokens are named `Token`. */
export type OAuthConnection<Token extends string = string> =
  CredentialSource<Token> &
    Required<
      Pick<
        CredentialSource,
        | "account"
        | "revokeAccount"
        | "constructAccessUrl"
        | "listGrants"
        | "handOver"
      >
    > & {
      /** The scopes the skill asks the human to grant, keyed by token name. */
      scopes: Record<string, string[]>;
      /**
       * Finishes an authorization when the provider redirects the human back to `redirectUri`.
       *
       * @param url The callback request's URL, absolute or relative to `redirectUri`.
       * @returns The grant that became connected.
       * @throws {ConnectionFailedError} If connecting failed, such as when the provider refuses the code, but the human can try again at its `url`.
       * @throws {AlreadyConnectedError} If the human already connected the account at this link, such as by opening it a second time.
       * @throws {AgentJamError} If the human denied access or some of the scopes, the authorization expired, or the provider refuses the code.
       */
      callback(url: string | URL): Promise<ConnectionGrant>;
      /**
       * Answers a request to the connection's account chooser, which `authorize` links to once the human must pick
       * one of several accounts. A custom server passes each request at `redirectUri` here before `callback()`.
       *
       * @param url The request's URL, absolute or relative to `redirectUri`.
       * @returns The chooser's response, or undefined when `url` is a provider's callback rather than the chooser.
       */
      respond(url: string | URL): Promise<SourceResponse | undefined>;
      /** Lists the accounts the principal of `grant` connected, with whether each covers the connection's scopes. */
      accounts(grant: ConnectionGrant): Promise<ListedAccount[]>;
      /**
       * Revokes a human's grant for one account with the provider, or for each of their accounts, and forgets its
       * tokens, which ends every task and schedule that uses it.
       *
       * @param principal The human whose account to disconnect.
       * @param accountId The account to disconnect, or every one of the human's when left out.
       * @returns Resolves once the grants are revoked.
       * @throws {AgentJamError} If the provider refuses the revocation.
       */
      revoke(principal: string, accountId?: string): Promise<void>;
    };

/** @internal What an any-of connection needs of each option to pick and pin its accounts, and the pages need to name it. */
export type ChoosableConnection = {
  vault: GrantVault;
  redirectUri: string;
  clientSecret: string;
  label: string;
  icon: string | undefined;
};

const vaultBindings = new WeakMap<CredentialSource, VaultBinding>();

const choosable = new WeakMap<CredentialSource, ChoosableConnection>();

/** @internal The vault and client settings of `source`, when `oauthConnection()` built it. */
export const choosableOf = (source: CredentialSource) => choosable.get(source);

const challengeOf = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

const grantedScopes = (
  { tokens, scopes }: ReturnType<OAuthProfile["parseTokens"]>,
  requested: Record<string, string[]>,
) =>
  Object.fromEntries(
    Object.keys(tokens).map((name) => [
      name,
      scopes?.[name] ?? requested[name] ?? [],
    ]),
  );

const refusal = ({ code, description }: TokenError) =>
  new AgentJamError(
    `The provider refused the token request: ${description ?? code}`,
  );

/** How long a refresh backs off before asking a provider that failed to answer again. */
const refreshRetry: BackoffTiming = { initialDelay: 500, maxDelay: 2_000 };

const maxRefreshRetries = 3;

const isProviderBusy = (status: number) =>
  status >= 500 || status === 408 || status === 429;

/**
 * @internal Lets `agent` reach its relay's grants for `source`, when it's an OAuth connection.
 *
 * @returns Whether `source` keeps its grants on the relay.
 * @throws {AgentJamError} If another agent already serves the connection.
 */
export const bindGrantVault = (
  source: CredentialSource,
  agent: string,
  link: VaultLink,
) => {
  const binding = vaultBindings.get(source);
  binding?.bind(agent, link);

  return binding !== undefined;
};

/** @internal Frees `source` for another agent once `agent` stops serving it. */
export const unbindGrantVault = (source: CredentialSource, agent: string) =>
  vaultBindings.get(source)?.unbind(agent);

/** @internal Tells `source`'s watchers that the relay revoked a grant, when `source` keeps its grants there. */
export const receiveRevocation = (
  source: CredentialSource,
  revocation: Revocation,
) => vaultBindings.get(source)?.receiveRevocation(revocation);

/**
 * Connects a skill to a human's account with an OAuth 2.0 provider. Each human connects once, and their
 * later tasks and schedules reuse the grant while it covers their scopes, whichever agent requested them.
 * Those waiting on the human at the same time share one link, which connects them all.
 *
 * @param options The provider, its scopes and client credentials, and the callback URL.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If the options pass both `endpoints` and a `profile`, or neither.
 */
export const oauthConnection = <Token extends string = string>(
  options: OAuthConnectionOptions<Token>,
): OAuthConnection<Token> => {
  const {
    provider,
    scopes,
    clientId,
    clientSecret,
    redirectUri,
    accessUrl,
    revokeOnEnd = false,
    select,
    label = provider,
    icon,
  } = options;
  const profile = resolveProfile(options);
  const requested = constructScopeRecord(scopes, profile.defaultToken);
  const urls = profile.endpoints;
  const listeners = new Set<(event: ConnectionEvent) => void>();
  const client = { clientId, clientSecret };

  const requestTokens = async (form: Record<string, string>) => {
    const response = await postForm(
      urls.token,
      { client_id: clientId, client_secret: clientSecret, ...form },
      { accept: "application/json" },
    );
    const body = (await response.json().catch(() => ({}))) as TokenResponse;

    return {
      body,
      error: profile.readError(response, body),
      status: response.status,
    };
  };

  const requestRefresh = async (refreshToken: string) => {
    const form = { grant_type: "refresh_token", refresh_token: refreshToken };

    for (let retries = 0; ; retries++) {
      const isLastTry = retries === maxRefreshRetries;

      try {
        const answer = await requestTokens(form);

        if (!isProviderBusy(answer.status) || isLastTry) return answer;
      } catch (error) {
        if (isLastTry) throw error;
      }

      await sleep(computeBackoff(retries, refreshRetry));
    }
  };

  const emit = (event: ConnectionEvent) => {
    for (const listener of listeners) listener(event);
  };

  const mintLink = (
    wanted: Record<string, string[]>,
    loginHint?: string,
    bound = false,
  ) => {
    const state = `${provider}.${randomBytes(16).toString("base64url")}`;
    const verifier = profile.pkce
      ? randomBytes(32).toString("base64url")
      : undefined;
    const url = new URL(urls.authorize);
    const pickAccount = bound || loginHint !== undefined;
    const params = {
      ...profile.constructAuthorizeParams(wanted),
      ...(pickAccount && profile.constructAccountParams?.(loginHint)),
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      ...(verifier === undefined
        ? {}
        : {
            code_challenge: challengeOf(verifier),
            code_challenge_method: "S256",
          }),
    };

    for (const [name, value] of Object.entries(params)) {
      url.searchParams.set(name, value);
    }

    return {
      state,
      url: url.toString(),
      ...(verifier !== undefined && { verifier }),
    };
  };

  const refreshTokens = async (
    name: string,
    refreshToken: string,
    previous?: Record<string, Tokens>,
  ) => {
    const { body, error } = await requestRefresh(refreshToken);
    if (error && profile.lostGrantErrors.includes(error.code)) {
      throw new LostGrantError(`The provider lost the grant (${error.code})`);
    }

    if (error) throw refusal(error);

    const { tokens } = profile.parseTokens(body, previous);
    const issued = tokens[name];
    if (!issued) {
      throw new AgentJamError(
        `The provider's refresh response has no token named "${name}"`,
      );
    }

    return {
      tokens: { ...tokens, [name]: { refreshToken, ...issued } },
      accessToken: issued.accessToken,
    };
  };

  const revokeTokens = async (
    tokens: Record<string, Tokens>,
    keepShared: boolean,
  ) => {
    for (const [name, issued] of Object.entries(tokens)) {
      if (!keepShared || !profile.sharedTokens.includes(name)) {
        await profile.revokeTokens(issued, client);
      }
    }
  };

  const parseTokens = async (
    body: TokenResponse,
    previous?: Record<string, Tokens>,
  ) => {
    const parsed = profile.parseTokens(body, previous);
    const issued = parsed.tokens[profile.defaultToken];
    if (!profile.fetchAccount || !issued) return parsed;

    return {
      ...parsed,
      account: await profile.fetchAccount(issued, parsed.account),
    };
  };

  const hooks: VaultHooks = {
    mintLink,
    parseTokens,
    refreshTokens,
    revokeTokens,
    emit,
  };
  const settings = {
    provider,
    requested,
    impliedScopes: profile.impliedScopes,
    revokeOnEnd,
  };
  const binding = new VaultBinding(provider, emit);
  const vault: GrantVault = new RemoteGrantVault(settings, hooks, binding);
  const chooser: Chooser = {
    provider,
    label: `${label} account`,
    redirectUri,
    key: constructChooserKey(clientSecret),
    options: [{ option: provider, provider, label, icon, vault }],
    emit,
  };

  const emitRelink = (relink: Relink | undefined, reason: string) => {
    if (!relink) return;

    for (const grant of relink.grants) {
      emit({ type: "required", provider, grant, url: relink.url, reason });
    }
  };

  const storeIssued = async (
    state: string,
    authorization: PendingAuthorization,
    code: string,
  ) => {
    const { verifier, scopes: wanted } = authorization;
    const { body, error } = await requestTokens({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      ...(verifier === undefined ? {} : { code_verifier: verifier }),
    });
    if (error) throw refusal(error);

    const granted = grantedScopes(profile.parseTokens(body), wanted);

    return vault.storeGrant(state, body, granted);
  };

  const exchange = async (
    state: string,
    authorization: PendingAuthorization,
    code: string,
  ) => {
    const { ready, account, relink } = await storeIssued(
      state,
      authorization,
      code,
    ).catch(async (error: unknown) => {
      // WARNING: the exchange's own failure is what the callback reports, so a failed reopening only leaves the old link.
      const reopened = await vault.reopenLink(state).catch(() => undefined);
      if (!reopened) throw error;

      emitRelink(reopened, "Connecting failed, so try again at the new link");
      throw new ConnectionFailedError(
        provider,
        describeError(error),
        reopened.url,
      );
    });

    emitRelink(relink, "Grant every permission the link asks for");

    for (const grant of ready) {
      emit({ type: "ready", provider, grant, ...(account && { account }) });
    }

    const [first] = ready;
    if (first) return first;

    throw new AgentJamError(
      relink
        ? "The human didn't grant every scope, so they must consent again at a new link"
        : "No task waits on this authorization any more",
    );
  };

  const connection: OAuthConnection<Token> = {
    provider,
    scopes: requested,
    revokeOnEnd,

    authorize: (grant, { input, account, pinTo } = {}) =>
      resolveAccount(chooser, grant, {
        hint: account ?? select?.({ input }),
        pinTo,
      }),

    respond: (url) => answerChooser(chooser, new URL(url, redirectUri)),

    accounts: (grant) => vault.listAccounts(grant),

    constructAccessUrl: async (grant) =>
      accessUrl ?? profile.constructAccessUrl?.(client) ?? vault.link(grant),

    callback: async (callbackUrl) => {
      const query = new URL(callbackUrl, redirectUri).searchParams;
      const state = query.get("state") ?? "";

      const denial = query.get("error");
      if (denial !== null) {
        const reason = `The human denied access (${denial})`;
        for (const grant of await vault.deny(state)) {
          emit({ type: "denied", provider, grant, reason });
        }

        throw new AgentJamError(reason);
      }

      const code = query.get("code");
      if (code === null) {
        throw new AgentJamError("The OAuth callback has no code");
      }

      const authorization = await vault.consume(state);

      return exchange(state, authorization, code);
    },

    token: (holder, name: string = profile.defaultToken) =>
      vault.readToken(holder, name),

    account: (holder) => vault.readAccount(holder),

    release: (holder) => vault.release(holder),

    handOver: (from, to) => vault.handOver(from, to),

    revoke: (principal, accountId) => vault.revoke(principal, accountId),

    revokeAccount: (revocation) => vault.revokeAccount(revocation),

    listGrants: () => vault.listGrants(),

    watch: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  vaultBindings.set(connection, binding);
  choosable.set(connection, {
    vault,
    redirectUri,
    clientSecret,
    label,
    icon,
  });

  return connection;
};

const holderKey = ({ requester, id }: ConnectionHolder) =>
  JSON.stringify([requester, id]);

/** A connection event about the one proposal its `grant` names. */
export type HolderEvent = Exclude<ConnectionEvent, { type: "revoked" }>;

type Expectation = {
  providers: Set<string>;
  /** Resolves with why the wait failed, or undefined once every provider is connected. */
  outcome: PromiseWithResolvers<unknown>;
};

/** Holds back one-off tasks until the requester's human connected every account their skill still needs. */
export class Readiness {
  private readonly awaited = new Map<string, Expectation>();

  public expect(holder: ConnectionHolder, providers: string[]) {
    if (providers.length === 0) return;

    this.awaited.set(holderKey(holder), {
      providers: new Set(providers),
      outcome: Promise.withResolvers<unknown>(),
    });
  }

  public settle(provider: string, holder: ConnectionHolder) {
    const entry = this.awaited.get(holderKey(holder));
    if (!entry?.providers.delete(provider)) return;

    if (entry.providers.size === 0) entry.outcome.resolve(undefined);
  }

  /** Resolves once `holder` is ready, and throws if `signal` aborted first. */
  public async wait(holder: ConnectionHolder, signal: AbortSignal) {
    const key = holderKey(holder);
    const entry = this.awaited.get(key);
    if (!entry) return;

    const stop = () => entry.outcome.resolve(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    try {
      const failure = await entry.outcome.promise;
      if (failure !== undefined) throw failure;
    } finally {
      signal.removeEventListener("abort", stop);
      this.awaited.delete(key);
    }
  }

  public forget(holder: ConnectionHolder) {
    this.awaited.delete(holderKey(holder));
  }
}

/** Holds back the connection events of each proposal still being judged, since a relay tracks only the actions a proposal's verdict asked for. */
export class VerdictGate {
  private readonly held = new Map<string, HolderEvent[]>();

  public close(holder: ConnectionHolder) {
    this.held.set(holderKey(holder), []);
  }

  /** Keeps `event` until its proposal's gate opens, telling whether it did. */
  public defer(event: HolderEvent) {
    const held = this.held.get(holderKey(event.grant));
    if (!held) return false;

    held.push(event);

    return true;
  }

  /** Opens the proposal's gate once its verdict is posted, returning the events it held back. */
  public open(holder: ConnectionHolder) {
    const key = holderKey(holder);
    const held = this.held.get(key) ?? [];
    this.held.delete(key);

    return held;
  }
}
