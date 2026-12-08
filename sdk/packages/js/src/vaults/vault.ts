import { AgentJamError } from "../errors.js";
import type {
  Account,
  AccountRevocation,
  ParsedTokens,
  TokenResponse,
  Tokens,
} from "../providers.js";

/** The task or schedule `id` that `requester` proposed. */
export type ConnectionHolder = {
  /** The agent that proposed the task or schedule. */
  requester: string;
  /** The id of the task or schedule. */
  id: string;
};

/** A task or schedule that uses the account of `principal`, the human whose request started its chain. */
export type ConnectionGrant = ConnectionHolder & {
  /** The human's email, or `guest:<agent>` for an unclaimed guest. */
  principal: string;
};

/** An account a human connected, and whether its grant covers every scope the connection asks for. */
export type ListedAccount = {
  /** The account, whose `id` is empty when the provider doesn't name accounts. */
  account: Account;
  /** Whether the account's grant covers the connection's scopes, so a task can use it without consenting again. */
  covers: boolean;
};

/** A proposal whose account with `provider` became connected or was denied, or a human's account that stopped being connected. */
export type ConnectionEvent =
  | {
      /** Marks an account that became connected. */
      type: "ready";
      /** The provider of the account. */
      provider: string;
      /** The proposal the account was connected for. */
      grant: ConnectionGrant;
      /** The account the proposal is pinned to, if the provider names it. */
      account?: Account;
      /** The provider of the option the account connected through, when `provider` is an any-of connection's. */
      via?: string;
    }
  | {
      /** Marks a consent that granted fewer scopes than the proposal needs, which the human retries at a new link. */
      type: "required";
      /** The provider of the account. */
      provider: string;
      /** The proposal still waiting on the account. */
      grant: ConnectionGrant;
      /** The new link the human consents at. */
      url: string;
      /** What the human must do at `url`. */
      reason: string;
    }
  | {
      /** Marks an authorization the human denied. */
      type: "denied";
      /** The provider of the account. */
      provider: string;
      /** The proposal the account was denied for. */
      grant: ConnectionGrant;
      /** Why the authorization failed. */
      reason: string;
    }
  | {
      /** Marks an account that stopped being connected. */
      type: "revoked";
      /** The provider of the account. */
      provider: string;
      /** The human whose account it was. */
      principal: string;
      /** The agents whose tasks and schedules used the account. */
      requesters: string[];
      /** The tasks and schedules pinned to the account, which are the only work its revocation ends. */
      holders: ConnectionHolder[];
      /** The account that stopped being connected, if the provider names it. */
      account?: Account;
      /** Why the account is no longer connected. */
      reason: string;
    };

/** @internal Thrown when an OAuth callback's `state` names no authorization the connection is waiting on. */
export class UnknownStateError extends AgentJamError {
  public constructor() {
    super("The OAuth callback answers no pending authorization");
  }
}

/** @internal Thrown when the provider reports that the grant behind a refresh token is gone. */
export class LostGrantError extends AgentJamError {}

/** @internal What an OAuth connection asks of whichever vault holds its grants. */
export type VaultSettings = {
  provider: string;
  requested: Record<string, string[]>;
  impliedScopes: Record<string, string[]>;
  revokeOnEnd: boolean;
};

/** @internal A consent link with the provider, along with the state and PKCE verifier its callback answers with. */
export type MintedLink = { state: string; verifier?: string; url: string };

/** @internal The tokens a refresh issued, merged into those it refreshed, and the access token it was for. */
export type RefreshedTokens = {
  tokens: Record<string, Tokens>;
  accessToken: string;
};

/** @internal How a vault runs the provider's side of the flow, which the connection's profile and client decide. */
export type VaultHooks = {
  /** Mints a consent link, which suggests `loginHint` when given and lets the human pick an account when `bound` to one holder. */
  mintLink(
    scopes: Record<string, string[]>,
    loginHint?: string,
    bound?: boolean,
  ): MintedLink;
  /** Reads a code exchange's tokens, asking the provider for the account when the response doesn't name it. */
  parseTokens(
    body: TokenResponse,
    previous?: Record<string, Tokens>,
  ): Promise<ParsedTokens>;
  /** Throws `LostGrantError` once the provider no longer honors `refreshToken`. */
  refreshTokens(
    name: string,
    refreshToken: string,
    previous?: Record<string, Tokens>,
  ): Promise<RefreshedTokens>;
  revokeTokens(
    tokens: Record<string, Tokens>,
    keepShared: boolean,
  ): Promise<void>;
  emit(event: ConnectionEvent): void;
};

/** @internal An authorization the callback of its link consumed. */
export type PendingAuthorization = {
  principal: string;
  /** The PKCE verifier, unless the provider's profile doesn't use PKCE. */
  verifier?: string;
  scopes: Record<string, string[]>;
  /** The only proposal a bound link connects, unless the link is the principal's shared one. */
  holder?: ConnectionHolder;
};

/** @internal Whether pinning a proposal to an account held it, needs the human to widen that account's grant, or found no such account. */
export type PinOutcome =
  | { status: "pinned"; account: Account }
  | {
      status: "uncovered";
      account: Account;
      /** The scopes a link widening the account's grant asks for. */
      scopes: Record<string, string[]>;
    }
  | { status: "unknown" };

/** @internal What a link only one proposal waits on asks for, and the account it suggests. */
export type BoundLink = {
  scopes?: Record<string, string[]>;
  loginHint?: string;
};

/** @internal A link the human consents at again, and the proposals to tell about it. */
export type Relink = { url: string; grants: ConnectionGrant[] };

/** @internal The proposals a code exchange connected, and those that must consent again at `relink`. */
export type SettledGrant = {
  ready: ConnectionGrant[];
  /** The account the ready proposals are pinned to, if the provider names it. */
  account?: Account;
  relink?: Relink;
};

/** @internal Keeps an OAuth connection's grants, links and pending authorizations on the executor's relay. */
export interface GrantVault {
  /** Lists the accounts the principal of `grant` connected, with whether each covers the connection. */
  listAccounts(grant: ConnectionGrant): Promise<ListedAccount[]>;
  /** Pins `grant` to the principal's account `accountId` when its grant covers the connection, moving it off any other account. */
  pin(grant: ConnectionGrant, accountId: string): Promise<PinOutcome>;
  /**
   * Pins `grant` to the principal's account when they have only one and it covers the connection, or else puts it on
   * their shared link, which widens that one account's grant when they have one.
   */
  authorize(
    grant: ConnectionGrant,
    loginHint?: string,
  ): Promise<string | undefined>;
  /** Puts `grant` on the principal's shared link, which connects every proposal waiting on it to whichever account the human picks. */
  link(grant: ConnectionGrant, loginHint?: string): Promise<string>;
  /** Mints a link only `grant` waits on, which pins it to whichever account the human connects there. */
  bind(grant: ConnectionGrant, link: BoundLink): Promise<string>;
  consume(state: string): Promise<PendingAuthorization>;
  /** Drops the link `state` belongs to, returning the proposals that waited on it. */
  deny(state: string): Promise<ConnectionGrant[]>;
  storeGrant(
    state: string,
    body: TokenResponse,
    granted: Record<string, string[]>,
  ): Promise<SettledGrant>;
  /** Lets the human retry once connecting at the link of `state` failed, returning where unless they no longer can. */
  reopenLink(state: string): Promise<Relink | undefined>;
  readToken(holder: ConnectionHolder, name: string): Promise<string>;
  readAccount(holder: ConnectionHolder): Promise<Account | undefined>;
  release(holder: ConnectionHolder): Promise<void>;
  /** Pins `to` to the account `from` is pinned to, if any, so it keeps that account once `from` is released. */
  handOver(from: ConnectionHolder, to: ConnectionHolder): Promise<void>;
  /** Revokes the principal's account `accountId`, or every account of theirs when it's left out. */
  revoke(principal: string, accountId?: string): Promise<void>;
  revokeAccount(revocation: AccountRevocation): Promise<void>;
  listGrants(): Promise<ConnectionGrant[]>;
}

export const lostGrant = "The human revoked access, or the grant expired";

export const missingRefreshToken =
  "The access token expired, and the provider issued no refresh token";

export const unconnectedHolder = "The account isn't connected for this task";

export const expiredAuthorization =
  "The authorization expired, so the human must start over from a new link";

export const grantOf = (
  { requester, id }: ConnectionHolder,
  principal: string,
): ConnectionGrant => ({ requester, id, principal });

export const requestersOf = (holders: ConnectionHolder[]) => [
  ...new Set(holders.map(({ requester }) => requester)),
];

/** The account a grant stands for when its provider doesn't name accounts, so each human keeps one such grant. */
export const unnamedAccount: Account = { id: "" };

export const accountIdOf = (account?: Account) => account?.id ?? "";

export const isSameHolder = (
  first: ConnectionHolder,
  second: ConnectionHolder,
) => first.requester === second.requester && first.id === second.id;

export const unionScopes = (
  first: Record<string, string[]>,
  second: Record<string, string[]>,
) =>
  Object.fromEntries(
    [...new Set([...Object.keys(first), ...Object.keys(second)])].map(
      (token) => [
        token,
        [...new Set([...(first[token] ?? []), ...(second[token] ?? [])])],
      ],
    ),
  );

/** Whether `granted` holds every scope of `wanted`, counting the scopes each granted scope implies. */
export const coversScopes = (
  granted: Record<string, string[]>,
  wanted: Record<string, string[]>,
  impliedScopes: Record<string, string[]>,
) =>
  Object.entries(wanted).every(([token, needed]) => {
    const held = new Set(
      (granted[token] ?? []).flatMap((scope) => [
        scope,
        ...(impliedScopes[scope] ?? []),
      ]),
    );

    return needed.every((scope) => held.has(scope));
  });
