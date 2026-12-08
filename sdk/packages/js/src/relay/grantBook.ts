import { setTimeout as sleep } from "node:timers/promises";
import {
  AccessRequiredError,
  AgentJamError,
  ConnectionRevokedError,
} from "../errors.js";
import type { Account, AccountRevocation, Tokens } from "../providers.js";
import type { ConnectionGrant, ConnectionHolder } from "../vaults/vault.js";
import {
  accountIdOf,
  coversScopes,
  isSameHolder,
  unconnectedHolder,
  unionScopes,
  UnknownStateError,
} from "../vaults/vault.js";
import type {
  ClosedGrant,
  ConsumedAuthorization,
  GrantCoverage,
  IssuedGrant,
  LinkAuthorization,
  OAuthChannel,
  OAuthHolder,
  PinCoverage,
  ReleasedHolder,
  RevokedGrant,
  ScopeRequest,
  StoredGrant,
  TokenLease,
} from "./grants.js";

type Scopes = Record<string, string[]>;

/** The human a task or schedule serves, and the providers whose own action it waits on its human to take. */
export type HeldWork = { principal: string; awaiting: string[] };

/** Finds the work behind `holder`, or undefined when `executor` runs no such task or schedule. */
export type HolderLookup = (
  executor: string,
  holder: ConnectionHolder,
) => HeldWork | undefined;

/** What the executor's live sessions hear once a grant some of its work held is revoked. */
export type RevocationNotice = {
  provider: string;
  principal: string;
  reason: string;
  holders: ConnectionHolder[];
};

type Owner = { executor: string; provider: string; principal: string };

type Waiting = ConnectionHolder & { requested: Scopes };

// Invariant: a principal has at most one current link per executor and provider, which holders join until it settles,
// and any number of bound links, which are never current and only their own holder waits on.
type Link = Owner & {
  state: string;
  verifier: string | null;
  scopes: Scopes;
  impliedScopes: Scopes;
  url: string;
  waiting: Waiting[];
  current: boolean;
  bound: boolean;
  expiresAt: number;
  consumedAt?: number;
  settledAt?: number;
};

// Invariant: a principal has at most one grant per account of each executor's provider, and a holder holds at most one
// grant of each executor's provider.
type Grant = Owner & {
  account: Account | null;
  tokens: Record<string, Tokens>;
  scopes: Scopes;
  holders: ConnectionHolder[];
  version: number;
  retainIdle: boolean;
  leasedUntil?: number;
};

const authorizationTtlMs = 60 * 60_000;

const exchangeWaitMs = 10_000;

const exchangePollMs = 20;

const expirySkewMs = 60_000;

const refreshLeaseMs = 30_000;

const refreshPollMs = 20;

const linkKeyOf = (executor: string, provider: string, state: string) =>
  JSON.stringify([executor, provider, state]);

const holderKeyOf = ({ requester, id }: ConnectionHolder) =>
  JSON.stringify([requester, id]);

const holderOf = ({ requester, id }: ConnectionHolder) => ({ requester, id });

const isOwnedBy = (owned: Owner, { executor, provider, principal }: Owner) =>
  owned.executor === executor &&
  owned.provider === provider &&
  owned.principal === principal;

const addHolders = (holders: ConnectionHolder[], added: ConnectionHolder[]) => [
  ...holders,
  ...added
    .filter((holder) => !holders.some((held) => isSameHolder(held, holder)))
    .map(holderOf),
];

const removeHolders = <Held extends ConnectionHolder>(
  holders: Held[],
  removed: ConnectionHolder[],
) =>
  holders.filter(
    (holder) => !removed.some((each) => isSameHolder(each, holder)),
  );

const mergeWaiting = (kept: Waiting[], added: Waiting[]) => [
  ...removeHolders(kept, added),
  ...added,
];

const mergeTokens = (
  kept: Record<string, Tokens>,
  added: Record<string, Tokens>,
) =>
  Object.fromEntries(
    Object.entries({ ...kept, ...added }).map(([name, token]) => {
      const refreshToken = token.refreshToken ?? kept[name]?.refreshToken;

      return [name, { ...token, ...(refreshToken && { refreshToken }) }];
    }),
  );

const isFresh = ({ expiresAt }: Tokens, now: number) =>
  expiresAt === undefined || expiresAt - expirySkewMs > now;

/**
 * Keeps the OAuth grants of a relay's executors in memory, as the AgentJam network keeps them, while each executor
 * runs its providers' flows. Each executor reaches only its own grants, through the channel `channelFor()` returns.
 */
export class GrantBook {
  private readonly links = new Map<string, Link>();
  private readonly grants = new Set<Grant>();
  /** The principal of each subscription a completed task handed its grants to, which the relay knows no chain of. */
  private readonly inherited = new Map<string, string>();

  /**
   * @param lookup Finds the human each task or schedule serves.
   * @param onRevoked Tells an executor's live sessions about a grant revoked while its work held it.
   */
  public constructor(
    private readonly lookup: HolderLookup,
    private readonly onRevoked: (
      executor: string,
      notice: RevocationNotice,
    ) => void,
  ) {}

  /** Returns how `executor` reaches its grants. */
  public channelFor(executor: string): OAuthChannel {
    return {
      authorize: async (holder, scopes) =>
        this.authorize(executor, holder, scopes),
      listAccounts: async (holder) =>
        this.listOwned(this.ownerOf(executor, holder)).map(
          ({ account, scopes }) => ({ account: account ?? { id: "" }, scopes }),
        ),
      pin: async (holder, account, scopes) =>
        this.pin(executor, holder, account, scopes),
      storeLink: async (link) => this.storeLink(executor, link),
      consumeLink: (provider, state) =>
        this.consumeLink(executor, provider, state),
      denyLink: async (provider, state) =>
        this.denyLink(executor, provider, state),
      abandonLink: async (provider, state) =>
        this.abandonLink(executor, provider, state),
      storeGrant: async (grant) => this.storeGrant(executor, grant),
      leaseToken: async (holder, name) =>
        this.leaseToken(executor, holder, name),
      storeRefreshed: async (holder, version, tokens) =>
        this.storeRefreshed(executor, holder, version, tokens),
      abandonLease: async (holder, version) =>
        this.abandonLease(executor, holder, version),
      reportLost: async (holder) => this.reportLost(executor, holder),
      readAccount: async (holder) => this.readAccount(executor, holder),
      release: async (holder) => this.release(executor, holder),
      revoke: async (provider, principal, account) =>
        this.revoke({ executor, provider, principal }, account),
      revokeAccount: async (provider, revocation) =>
        this.revokeAccount(executor, provider, revocation),
      listHolders: async (provider) => this.listHolders(executor, provider),
    };
  }

  /** Lets `to` hold every grant `from` holds, as a subscription keeps the accounts of the task that started it. */
  public handOver(from: ConnectionHolder, to: ConnectionHolder) {
    for (const grant of this.grants) {
      if (!grant.holders.some((held) => isSameHolder(held, from))) continue;

      grant.holders = addHolders(grant.holders, [to]);
      this.inherited.set(holderKeyOf(to), grant.principal);
    }
  }

  private authorize(
    executor: string,
    holder: OAuthHolder,
    { requested, impliedScopes }: ScopeRequest,
  ): GrantCoverage {
    const owner = this.ownerOf(executor, holder);
    const [only, ...others] = this.listOwned(owner);
    const solo = others.length === 0 ? only : undefined;

    if (solo && coversScopes(solo.scopes, requested, impliedScopes)) {
      this.pinHolders(solo, [holder]);

      return { status: "ready" };
    }

    const link = this.findPending(owner);
    if (link && coversScopes(link.scopes, requested, impliedScopes)) {
      link.waiting = mergeWaiting(link.waiting, [
        { ...holderOf(holder), requested },
      ]);

      return { status: "required", url: link.url };
    }

    const wanted = [solo?.scopes ?? {}, link?.scopes ?? {}, requested];

    return { status: "mint", scopes: wanted.reduce(unionScopes) };
  }

  private pin(
    executor: string,
    holder: OAuthHolder,
    account: string,
    { requested, impliedScopes }: ScopeRequest,
  ): PinCoverage {
    const grant = this.findAccountGrant(
      this.ownerOf(executor, holder),
      account,
    );
    if (!grant) return { status: "unknown" };

    if (!coversScopes(grant.scopes, requested, impliedScopes)) {
      return {
        status: "mint",
        scopes: unionScopes(grant.scopes, requested),
        loginHint: grant.account?.name ?? null,
      };
    }

    this.pinHolders(grant, [holder]);

    return { status: "ready" };
  }

  /** Keeps a link as the principal's current one, or as a bound one, unless it asks for less than its holders need. */
  private storeLink(
    executor: string,
    { holder, replaces, bound = false, ...link }: LinkAuthorization,
  ) {
    const { provider, state, verifier, scopes, url, impliedScopes } = link;
    const principal = holder
      ? this.ownerOf(executor, { ...holder, provider }).principal
      : this.findLinkPrincipal(executor, provider, replaces);
    const draft: Link = {
      executor,
      provider,
      principal,
      state,
      verifier,
      scopes,
      impliedScopes,
      url,
      waiting: holder
        ? [{ ...holderOf(holder), requested: holder.requested }]
        : [],
      current: !bound,
      bound,
      expiresAt: Date.now() + authorizationTtlMs,
    };

    const placed = bound
      ? this.placeBound(draft, replaces)
      : this.placeCurrent(draft);
    const unready = placed.waiting.filter(
      ({ requested }) => !coversScopes(placed.scopes, requested, impliedScopes),
    );
    if (unready.length === 0) {
      return { status: "linked", url: placed.url } as const;
    }

    const wanted = [
      placed.scopes,
      ...unready.map(({ requested }) => requested),
    ];

    return { status: "mint", scopes: wanted.reduce(unionScopes) } as const;
  }

  /** Joins the pending current link when it asks for enough, or else replaces it, carrying over its waiting holders. */
  private placeCurrent(draft: Link) {
    const pending = this.findPending(draft);
    if (
      pending &&
      coversScopes(pending.scopes, draft.scopes, draft.impliedScopes)
    ) {
      pending.waiting = mergeWaiting(pending.waiting, draft.waiting);

      return pending;
    }

    const retired = [...this.links.values()].find(
      (link) => link.current && isOwnedBy(link, draft),
    );
    if (retired) retired.current = false;

    draft.waiting = mergeWaiting(retired?.waiting ?? [], draft.waiting);
    if (retired) retired.waiting = [];
    this.links.set(
      linkKeyOf(draft.executor, draft.provider, draft.state),
      draft,
    );

    return draft;
  }

  /** Keeps a link only its own holder waits on, which a link replacing a bound one inherits. */
  private placeBound(draft: Link, replaces: string | undefined) {
    const replaced =
      replaces === undefined
        ? undefined
        : this.links.get(linkKeyOf(draft.executor, draft.provider, replaces));
    const inherited =
      replaced?.bound && replaced.principal === draft.principal
        ? replaced.waiting
        : [];
    draft.waiting = draft.waiting.length > 0 ? draft.waiting : inherited;

    if (draft.waiting.length !== 1) {
      throw new AgentJamError(
        "A bound consent link needs the one holder it's minted for",
      );
    }

    this.links.set(
      linkKeyOf(draft.executor, draft.provider, draft.state),
      draft,
    );

    return draft;
  }

  /** Consumes a link once, while a callback racing another's exchange of it waits for that exchange to finish. */
  private async consumeLink(
    executor: string,
    provider: string,
    state: string,
  ): Promise<ConsumedAuthorization> {
    const key = linkKeyOf(executor, provider, state);

    while (true) {
      const link = this.links.get(key);
      if (!link) return { status: "unknown" };

      const now = Date.now();
      if (link.expiresAt <= now) {
        this.links.delete(key);

        return link.consumedAt === undefined
          ? { status: "expired" }
          : { status: "unknown" };
      }

      if (link.settledAt !== undefined) return { status: "settled" };

      if (link.consumedAt === undefined) {
        link.consumedAt = now;
        const { principal, verifier, scopes } = link;

        return { status: "pending", principal, verifier, scopes };
      }

      if (now >= link.consumedAt + exchangeWaitMs) return { status: "unknown" };

      await sleep(exchangePollMs);
    }
  }

  private denyLink(executor: string, provider: string, state: string) {
    const link = this.findLive(executor, provider, state);
    if (!link) throw new UnknownStateError();

    const holders =
      link.current || link.bound ? link.waiting.map(holderOf) : [];
    link.current = false;
    link.waiting = [];

    return { principal: link.principal, holders };
  }

  private abandonLink(executor: string, provider: string, state: string) {
    const link = this.findLive(executor, provider, state);
    const isReopenable =
      link &&
      (link.current || link.bound) &&
      link.consumedAt !== undefined &&
      link.settledAt === undefined;
    if (!isReopenable) return { status: "unknown" } as const;

    delete link.consumedAt;

    return { status: "reopened", url: link.url } as const;
  }

  /**
   * Stores a consumed link's tokens in the grant of the account they're for, holding every waiting holder they cover,
   * and settles the link. Holders still waiting on a current or bound link get a replacement link, while tokens no
   * holder needs, for an account with no grant and kept only while held, are discarded.
   */
  private storeGrant(executor: string, issued: IssuedGrant): StoredGrant {
    const { provider, state, account } = issued;
    const link = this.findLive(executor, provider, state);
    if (link?.consumedAt === undefined || link.settledAt !== undefined) {
      throw new AgentJamError(`No consumed ${provider} consent link matches`);
    }

    const owner = { executor, provider, principal: link.principal };
    const live = this.findAccountGrant(
      owner,
      accountIdOf(account ?? undefined),
    );
    const granted = { ...live?.scopes, ...issued.scopes };
    const isOpen = link.current || link.bound;
    const waiting = isOpen
      ? link.waiting
      : (this.findPending(owner)?.waiting ?? []);
    const isReady = ({ requested }: Waiting) =>
      coversScopes(granted, requested, link.impliedScopes);
    const ready = waiting.filter(isReady);
    const unready = waiting.filter((holder) => !isReady(holder));
    link.settledAt = Date.now();

    const relinked = [granted, ...unready.map(({ requested }) => requested)];
    const outcome = {
      principal: link.principal,
      ready: ready.map(holderOf),
      unready: unready.map(holderOf),
      relink:
        isOpen && unready.length > 0
          ? { scopes: relinked.reduce(unionScopes), replaces: state }
          : null,
    };

    if (!live && issued.revokeOnEnd && ready.length === 0) {
      return {
        ...outcome,
        discard: { keepShared: this.isAccountShared(owner, account) },
      };
    }

    const stored = live ?? this.createGrant(owner, account);
    stored.tokens = mergeTokens(stored.tokens, issued.tokens);
    stored.scopes = { ...stored.scopes, ...issued.scopes };
    stored.account = account;
    stored.retainIdle = !issued.revokeOnEnd;
    stored.version += 1;
    delete stored.leasedUntil;
    this.pinHolders(stored, ready);

    for (const settled of [link, this.findPending(owner)]) {
      if (settled) settled.waiting = removeHolders(settled.waiting, ready);
    }

    return { ...outcome, discard: null };
  }

  private leaseToken(
    executor: string,
    holder: OAuthHolder,
    name: string,
  ): TokenLease {
    const grant = this.findHeld(executor, holder);
    if (!grant) throw this.constructMissingError(executor, holder);

    const token = grant.tokens[name];
    if (!token) {
      throw new AgentJamError(
        `The ${holder.provider} grant has no token named "${name}"`,
      );
    }

    const now = Date.now();
    if (isFresh(token, now)) {
      return {
        status: "fresh",
        accessToken: token.accessToken,
        expiresAt: token.expiresAt ?? null,
      };
    }

    if (grant.leasedUntil !== undefined && grant.leasedUntil > now) {
      return { status: "busy", retryAfterMs: refreshPollMs };
    }

    grant.leasedUntil = now + refreshLeaseMs;

    return {
      status: "refresh",
      refreshToken: token.refreshToken ?? null,
      version: grant.version,
    };
  }

  private storeRefreshed(
    executor: string,
    holder: OAuthHolder,
    version: number,
    tokens: Record<string, Tokens>,
  ) {
    const grant = this.requireHeld(executor, holder);
    if (grant.version !== version) return false;

    grant.tokens = mergeTokens(grant.tokens, tokens);
    grant.version += 1;
    delete grant.leasedUntil;

    return true;
  }

  private abandonLease(executor: string, holder: OAuthHolder, version: number) {
    const grant = this.requireHeld(executor, holder);
    if (grant.version === version) delete grant.leasedUntil;
  }

  private reportLost(executor: string, holder: OAuthHolder): ClosedGrant {
    const { principal } = this.ownerOf(executor, holder);
    const grant = this.findHeld(executor, holder);
    if (!grant) return { principal, holders: [], account: null };

    this.grants.delete(grant);

    return { principal, holders: grant.holders, account: grant.account };
  }

  private readAccount(executor: string, holder: OAuthHolder) {
    const grant = this.findHeld(executor, holder);
    if (!grant) throw this.constructMissingError(executor, holder);

    return grant.account;
  }

  private release(executor: string, holder: OAuthHolder): ReleasedHolder {
    const grant = this.findHeld(executor, holder);
    if (!grant) return { status: "released", revoke: null };

    grant.holders = removeHolders(grant.holders, [holder]);
    if (grant.holders.length > 0 || grant.retainIdle) {
      return { status: "released", revoke: null };
    }

    this.grants.delete(grant);
    const keepShared = this.isAccountShared(grant, grant.account);

    return { status: "released", revoke: { tokens: grant.tokens, keepShared } };
  }

  private revoke(owner: Owner, account: string | undefined): RevokedGrant {
    const revoked = (
      account === undefined
        ? this.listOwned(owner)
        : [this.findAccountGrant(owner, account)]
    ).flatMap((grant) => {
      if (!grant) return [];

      this.closeGrant(
        grant,
        `${owner.executor} revoked its ${owner.provider} access`,
      );
      const keepShared = this.isAccountShared(grant, grant.account);
      const revoke = { tokens: grant.tokens, keepShared };

      return [{ revoke, holders: grant.holders, account: grant.account }];
    });
    const [first] = revoked;

    return {
      revoke: first?.revoke ?? null,
      holders: first?.holders ?? [],
      revoked,
    };
  }

  private revokeAccount(
    executor: string,
    provider: string,
    { id, subject, reason }: AccountRevocation,
  ): ClosedGrant[] {
    const revoked = [...this.grants].filter(
      ({ account, ...grant }) =>
        grant.executor === executor &&
        grant.provider === provider &&
        account?.id === id &&
        (subject === undefined || account.subject === subject),
    );

    return revoked.map((grant) => {
      this.closeGrant(grant, reason);
      const { principal, holders, account } = grant;

      return { principal, holders, account };
    });
  }

  private listHolders(executor: string, provider: string): ConnectionGrant[] {
    return [...this.grants]
      .filter(
        (grant) => grant.executor === executor && grant.provider === provider,
      )
      .flatMap(({ principal, holders }) =>
        holders.map((holder) => ({ ...holderOf(holder), principal })),
      );
  }

  private findWork(
    executor: string,
    holder: ConnectionHolder,
  ): HeldWork | undefined {
    const work = this.lookup(executor, holder);
    if (work) return work;

    const principal = this.inherited.get(holderKeyOf(holder));

    return principal === undefined ? undefined : { principal, awaiting: [] };
  }

  private ownerOf(executor: string, holder: OAuthHolder): Owner {
    const work = this.findWork(executor, holder);
    if (!work) {
      throw new AgentJamError(
        `${executor} executes no task or schedule ${holder.id} for ${holder.requester}`,
      );
    }

    return { executor, provider: holder.provider, principal: work.principal };
  }

  private findLinkPrincipal(
    executor: string,
    provider: string,
    replaces: string | undefined,
  ) {
    const replaced =
      replaces === undefined
        ? undefined
        : this.links.get(linkKeyOf(executor, provider, replaces));
    if (!replaced) {
      throw new AgentJamError(
        "A consent link needs a holder waiting on it or a link it replaces",
      );
    }

    return replaced.principal;
  }

  private findLive(executor: string, provider: string, state: string) {
    const link = this.links.get(linkKeyOf(executor, provider, state));

    return link && link.expiresAt > Date.now() ? link : undefined;
  }

  private findPending(owner: Owner) {
    const now = Date.now();

    return [...this.links.values()].find(
      (link) =>
        link.current &&
        link.settledAt === undefined &&
        link.expiresAt > now &&
        isOwnedBy(link, owner),
    );
  }

  private listOwned(owner: Owner) {
    return [...this.grants].filter((grant) => isOwnedBy(grant, owner));
  }

  private findAccountGrant(owner: Owner, account: string) {
    return this.listOwned(owner).find(
      (grant) => accountIdOf(grant.account ?? undefined) === account,
    );
  }

  private findHeld(executor: string, holder: OAuthHolder) {
    return [...this.grants].find(
      (grant) =>
        grant.executor === executor &&
        grant.provider === holder.provider &&
        grant.holders.some((held) => isSameHolder(held, holder)),
    );
  }

  private requireHeld(executor: string, holder: OAuthHolder) {
    const grant = this.findHeld(executor, holder);
    if (!grant) {
      throw new AgentJamError(`${holder.id} holds no ${holder.provider} grant`);
    }

    return grant;
  }

  private createGrant(owner: Owner, account: Account | null): Grant {
    const grant = {
      ...owner,
      account,
      tokens: {},
      scopes: {},
      holders: [],
      version: 0,
      retainIdle: false,
    };
    this.grants.add(grant);

    return grant;
  }

  /** Holds `holders` on `grant`, moving each off whichever other grant of the principal's it held. */
  private pinHolders(grant: Grant, holders: ConnectionHolder[]) {
    for (const other of this.listOwned(grant)) {
      if (other === grant) continue;

      other.holders = removeHolders(other.holders, holders);
    }

    grant.holders = addHolders(grant.holders, holders);
  }

  /** Whether another of the executor's principals still connects `account`, so its shared tokens stay. */
  private isAccountShared(
    { executor, provider }: Owner,
    account: Account | null,
  ) {
    if (!account) return false;

    return [...this.grants].some(
      (grant) =>
        grant.executor === executor &&
        grant.provider === provider &&
        grant.account?.id === account.id,
    );
  }

  private closeGrant(grant: Grant, reason: string) {
    this.grants.delete(grant);
    if (grant.holders.length === 0) return;

    const { executor, provider, principal, holders } = grant;
    this.onRevoked(executor, { provider, principal, reason, holders });
  }

  private constructMissingError(executor: string, holder: OAuthHolder) {
    const { provider, id } = holder;
    const isAwaiting = this.findWork(executor, holder)?.awaiting.includes(
      provider,
    );

    return isAwaiting
      ? new AccessRequiredError(
          provider,
          `${id} waits on its human to connect ${provider} again`,
        )
      : new ConnectionRevokedError(provider, unconnectedHolder);
  }
}
