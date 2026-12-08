import type { Account, AccountRevocation, Tokens } from "../providers.js";
import type { ConnectionGrant, ConnectionHolder } from "../vaults/vault.js";

type Scopes = Record<string, string[]>;

/** A task or schedule's hold on its principal's grant with `provider`. */
export type OAuthHolder = ConnectionHolder & { provider: string };

/** The scopes a skill asks for, and the scopes each granted scope implies. */
export type ScopeRequest = { requested: Scopes; impliedScopes: Scopes };

/** Whether the principal's only grant covers a holder, the shared link it waits on, or the scopes a new link must ask for. */
export type GrantCoverage =
  | { status: "ready" }
  | { status: "required"; url: string }
  | { status: "mint"; scopes: Scopes };

/** An account the holder's principal connected, with the scopes its grant holds. */
export type GrantedAccount = { account: Account; scopes: Scopes };

/** Whether pinning held the holder, needs a link widening the account's grant to `scopes`, or found no such account. */
export type PinCoverage =
  | { status: "ready" }
  | { status: "mint"; scopes: Scopes; loginHint: string | null }
  | { status: "unknown" };

/** A consent link the executor minted, which the network keeps until its callback. */
export type LinkAuthorization = {
  provider: string;
  state: string;
  verifier: string | null;
  scopes: Scopes;
  url: string;
  impliedScopes: Scopes;
  /** The holder that waits on the link, unless it replaces the link of `replaces`. */
  holder?: ConnectionHolder & { requested: Scopes };
  /** The state of the link whose waiting holders move onto this one, which stays bound when that link was. */
  replaces?: string;
  /** Set when only `holder` waits on the link, which then never becomes the principal's shared link. */
  bound?: boolean;
};

/** Where the network placed a link: as the current one at `url`, or nowhere, when the scopes it must ask for grew meanwhile. */
export type LinkPlacement =
  { status: "linked"; url: string } | { status: "mint"; scopes: Scopes };

/** The authorization a callback's state names, unless it lapsed, its grant was already stored, or it never existed. */
export type ConsumedAuthorization =
  | {
      status: "pending";
      principal: string;
      verifier: string | null;
      scopes: Scopes;
    }
  | { status: "expired" }
  | { status: "settled" }
  | { status: "unknown" };

/** Whether the link of an abandoned code exchange works again at `url`, or was superseded, expired or settled meanwhile. */
export type AbandonedAuthorization =
  { status: "reopened"; url: string } | { status: "unknown" };

/** The holders that waited on a link the human denied, which is none when a newer link replaced it. */
export type DeniedAuthorization = {
  principal: string;
  holders: ConnectionHolder[];
};

/** The tokens a code exchange issued, for the network to keep. */
export type IssuedGrant = {
  provider: string;
  state: string;
  tokens: Record<string, Tokens>;
  scopes: Scopes;
  account: Account | null;
  /** Set when the network drops the grant once no task or schedule holds it. */
  revokeOnEnd: boolean;
};

/** The holders a code exchange connected, those it left waiting, and what the executor does about the rest. */
export type StoredGrant = {
  principal: string;
  ready: ConnectionHolder[];
  unready: ConnectionHolder[];
  /** Set when the waiting holders need a new link, which replaces the one of `replaces`. */
  relink: { scopes: Scopes; replaces: string } | null;
  /** Set when the issued tokens connected nothing, so the executor revokes them with the provider. */
  discard: { keepShared: boolean } | null;
};

/** A current access token, a lease to refresh it, or how long another instance's lease still holds it. */
export type TokenLease =
  | { status: "fresh"; accessToken: string; expiresAt: number | null }
  /** `version` counts the grant's writes, so storing the refresh fails once another write came first. */
  | { status: "refresh"; refreshToken: string | null; version: number }
  | { status: "busy"; retryAfterMs: number };

/** Tokens the network stopped keeping, which the executor revokes with the provider. */
export type TokenRevocation = {
  tokens: Record<string, Tokens>;
  /** Set when another human still connects the same account, so its shared tokens stay. */
  keepShared: boolean;
};

/** A grant the network stopped keeping, with the tasks and schedules that held it and its account. */
export type ClosedGrant = {
  principal: string;
  holders: ConnectionHolder[];
  account?: Account | null;
};

/** What releasing a holder did: nothing while the relay still holds its work open, or dropped it, handing back the tokens of a grant the network stopped keeping. */
export type ReleasedHolder =
  { status: "open" } | { status: "released"; revoke: TokenRevocation | null };

/** A grant the executor revoked, with the tokens it revokes with the provider unless the grant was already gone. */
export type RevokedGrant = {
  revoke: TokenRevocation | null;
  holders: ConnectionHolder[];
  /** Every grant revoked, one per account, when a revocation of all the principal's accounts ended several. */
  revoked?: {
    revoke: TokenRevocation | null;
    holders: ConnectionHolder[];
    account: Account | null;
  }[];
};

/** Keeps the OAuth grants of an executor's connections on its relay, while the executor runs each provider's flow. */
export interface OAuthChannel {
  authorize(holder: OAuthHolder, scopes: ScopeRequest): Promise<GrantCoverage>;
  /** Lists the accounts the principal of `holder` connected for its provider. */
  listAccounts(holder: OAuthHolder): Promise<GrantedAccount[]>;
  /** Holds `holder` on its principal's grant for `account` when it covers the scopes, moving it off any other. */
  pin(
    holder: OAuthHolder,
    account: string,
    scopes: ScopeRequest,
  ): Promise<PinCoverage>;
  /** Keeps `link` until its callback, unless the scopes it must ask for grew meanwhile. */
  storeLink(link: LinkAuthorization): Promise<LinkPlacement>;
  consumeLink(provider: string, state: string): Promise<ConsumedAuthorization>;
  /** Drops the link of `state`, and throws `UnknownStateError` when the network doesn't know it. */
  denyLink(provider: string, state: string): Promise<DeniedAuthorization>;
  /** Hands back the link of `state` once its code exchange failed before the grant was stored. */
  abandonLink(provider: string, state: string): Promise<AbandonedAuthorization>;
  /** Stores a code exchange's tokens, which a retry with the same `state` may store again. */
  storeGrant(grant: IssuedGrant): Promise<StoredGrant>;
  leaseToken(holder: OAuthHolder, name: string): Promise<TokenLease>;
  /** Stores refreshed tokens, and returns false when another instance stored newer ones first. */
  storeRefreshed(
    holder: OAuthHolder,
    version: number,
    tokens: Record<string, Tokens>,
  ): Promise<boolean>;
  /** Ends the refresh lease of `version` early, so the next token request refreshes again. */
  abandonLease(holder: OAuthHolder, version: number): Promise<void>;
  reportLost(holder: OAuthHolder, reason: string): Promise<ClosedGrant>;
  /** Throws `ConnectionRevokedError` when `holder` holds no grant. */
  readAccount(holder: OAuthHolder): Promise<Account | null>;
  release(holder: OAuthHolder): Promise<ReleasedHolder>;
  /** Revokes the principal's grant for `account`, or every grant of theirs for the provider when it's left out. */
  revoke(
    provider: string,
    principal: string,
    account?: string,
  ): Promise<RevokedGrant>;
  revokeAccount(
    provider: string,
    revocation: AccountRevocation,
  ): Promise<ClosedGrant[]>;
  listHolders(provider: string): Promise<ConnectionGrant[]>;
}
