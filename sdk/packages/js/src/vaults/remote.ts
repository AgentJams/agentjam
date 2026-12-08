import { setTimeout as sleep } from "node:timers/promises";
import {
  AccessRequiredError,
  AgentJamError,
  AlreadyConnectedError,
  ConnectionRevokedError,
} from "../errors.js";
import type {
  Account,
  AccountRevocation,
  TokenResponse,
} from "../providers.js";
import type {
  LinkAuthorization,
  OAuthChannel,
  TokenLease,
  TokenRevocation,
} from "../relay/grants.js";
import type {
  BoundLink,
  ConnectionEvent,
  ConnectionGrant,
  ConnectionHolder,
  GrantVault,
  PendingAuthorization,
  PinOutcome,
  Relink,
  SettledGrant,
  VaultHooks,
  VaultSettings,
} from "./vault.js";
import {
  coversScopes,
  expiredAuthorization,
  grantOf,
  isSameHolder,
  lostGrant,
  LostGrantError,
  missingRefreshToken,
  requestersOf,
  UnknownStateError,
} from "./vault.js";

/** How long a token request waits on another instance's refresh before giving up. */
const leaseWaitMs = 30_000;

/** How long to wait before each retry of a revocation with the provider, once the network no longer holds the tokens. */
const revocationDelaysMs = [250, 1_000, 4_000];

/** How long to wait before each retry of storing a code exchange's tokens, while the human waits on the callback. */
const grantDelaysMs = [250, 1_000];

/** How long to wait before asking again to release a holder whose work the relay still holds open, doubling up to the cap. */
const firstReleaseDelayMs = 250;

const maxReleaseDelayMs = 60_000;

/** How long a reported revocation waits for its duplicate, from the network's notice or this instance's own request. */
const duplicateWindowMs = 60_000;

type Refresh = Extract<TokenLease, { status: "refresh" }>;

/** A grant the network stopped keeping, the tasks and schedules that held it, and its account if known. */
export type Revocation = {
  principal: string;
  reason: string;
  holders: ConnectionHolder[];
  account?: Account;
};

const retryRequest = async <T>(
  request: () => Promise<T>,
  delaysMs: number[],
) => {
  for (const delayMs of delaysMs) {
    try {
      return await request();
    } catch {
      await sleep(delayMs);
    }
  }

  return request();
};

const revocationKeyOf = ({ principal, holders }: Revocation) =>
  JSON.stringify([
    principal,
    holders
      .map(({ requester, id }) => JSON.stringify([requester, id]))
      .toSorted(),
  ]);

/** What an OAuth connection reaches through the agent that serves it. */
export type VaultLink = {
  channel: () => OAuthChannel;
  /** Tells the requesters whose work held a grant the executor revoked, so the relay ends that work. */
  announce: (revocation: Revocation) => Promise<void>;
  /** Asks the human to connect again for each holder of a grant the provider stopped honoring, returning the holders whose work can't wait. */
  requireAgain: (loss: Revocation) => Promise<ConnectionHolder[]>;
};

/** Points an OAuth connection at its relay's grants through the one agent that serves it. */
export class VaultBinding {
  private agent: string | undefined;
  private link: VaultLink | undefined;
  private readonly reported = new Map<string, NodeJS.Timeout>();

  public constructor(
    private readonly provider: string,
    private readonly emit: (event: ConnectionEvent) => void,
  ) {}

  public bind(agent: string, link: VaultLink) {
    if (this.agent !== undefined && this.agent !== agent) {
      throw new AgentJamError(
        `The ${this.provider} connection already serves ${this.agent}, so give ${agent} its own connection`,
      );
    }

    this.agent = agent;
    this.link = link;
  }

  public unbind(agent: string) {
    if (this.agent !== agent) return;

    this.agent = undefined;
    this.link = undefined;
  }

  public isBound() {
    return this.link !== undefined;
  }

  public reach() {
    if (!this.link) {
      throw new AgentJamError(
        `The ${this.provider} connection serves no agent yet, so connect an agent that declares it before using it`,
      );
    }

    return this.link;
  }

  /** Tells watchers about a revocation once, whether this instance's own request or the network's notice reports it first. */
  public receiveRevocation(revocation: Revocation) {
    const key = revocationKeyOf(revocation);
    const duplicate = this.reported.get(key);
    if (duplicate) {
      clearTimeout(duplicate);
      this.reported.delete(key);
      return;
    }

    const forget = () => this.reported.delete(key);
    this.reported.set(key, setTimeout(forget, duplicateWindowMs).unref());

    const { principal, reason, holders, account } = revocation;
    this.emit({
      type: "revoked",
      provider: this.provider,
      principal,
      requesters: requestersOf(holders),
      holders,
      ...(account && { account }),
      reason,
    });
  }
}

/**
 * Keeps an OAuth connection's grants on the executor's relay, which serializes every instance's changes. The executor
 * still runs the provider's flow, and revokes with the provider whatever tokens the relay hands back.
 */
export class RemoteGrantVault implements GrantVault {
  /** Invariant: holds each state whose grant request went out but never succeeded, since the network may have settled its link anyway. */
  private readonly settling = new Set<string>();

  public constructor(
    private readonly settings: VaultSettings,
    private readonly hooks: VaultHooks,
    private readonly binding: VaultBinding,
  ) {}

  public async listAccounts(grant: ConnectionGrant) {
    const { requested, impliedScopes } = this.settings;
    const accounts = await this.channel.listAccounts(this.holderOf(grant));

    return accounts.map(({ account, scopes }) => ({
      account,
      covers: coversScopes(scopes, requested, impliedScopes),
    }));
  }

  public async pin(
    grant: ConnectionGrant,
    accountId: string,
  ): Promise<PinOutcome> {
    const coverage = await this.channel.pin(
      this.holderOf(grant),
      accountId,
      this.settings,
    );

    switch (coverage.status) {
      case "ready": {
        const account = await this.readAccount(grant);

        return { status: "pinned", account: account ?? { id: accountId } };
      }

      case "mint": {
        const { scopes, loginHint } = coverage;
        const account = {
          id: accountId,
          ...(loginHint !== null && { name: loginHint }),
        };

        return { status: "uncovered", account, scopes };
      }

      case "unknown":
        return { status: "unknown" };
    }
  }

  public async authorize(grant: ConnectionGrant, loginHint?: string) {
    const coverage = await this.channel.authorize(
      this.holderOf(grant),
      this.settings,
    );

    switch (coverage.status) {
      case "ready":
        return undefined;

      case "required":
        return coverage.url;

      case "mint":
        return this.storeLink(
          coverage.scopes,
          { holder: this.waiting(grant) },
          loginHint,
        );
    }
  }

  public async link(grant: ConnectionGrant, loginHint?: string) {
    const coverage = await this.channel.authorize(
      this.holderOf(grant),
      this.settings,
    );
    if (coverage.status === "required") return coverage.url;

    const scopes =
      coverage.status === "mint" ? coverage.scopes : this.settings.requested;
    return this.storeLink(scopes, { holder: this.waiting(grant) }, loginHint);
  }

  public bind(
    grant: ConnectionGrant,
    { scopes = this.settings.requested, loginHint }: BoundLink,
  ) {
    return this.storeLink(
      scopes,
      { holder: this.waiting(grant), bound: true },
      loginHint,
    );
  }

  public async consume(state: string): Promise<PendingAuthorization> {
    const consumed = await this.channel.consumeLink(
      this.settings.provider,
      state,
    );

    switch (consumed.status) {
      case "pending": {
        const { principal, verifier, scopes } = consumed;

        return { principal, scopes, ...(verifier !== null && { verifier }) };
      }

      case "expired":
        throw new AgentJamError(expiredAuthorization);

      case "settled":
        throw new AlreadyConnectedError(this.settings.provider);

      case "unknown":
        throw new UnknownStateError();
    }
  }

  public async deny(state: string) {
    const { principal, holders } = await this.channel.denyLink(
      this.settings.provider,
      state,
    );

    return holders.map((holder) => grantOf(holder, principal));
  }

  public async storeGrant(
    state: string,
    body: TokenResponse,
    granted: Record<string, string[]>,
  ): Promise<SettledGrant> {
    const { provider, revokeOnEnd } = this.settings;
    const { tokens, account } = await this.hooks.parseTokens(body);
    const issued = {
      provider,
      state,
      tokens,
      scopes: granted,
      account: account ?? null,
      revokeOnEnd,
    };

    this.settling.add(state);
    const stored = await retryRequest(
      () => this.channel.storeGrant(issued),
      grantDelaysMs,
    );
    this.settling.delete(state);

    const grants = (holders: ConnectionHolder[]) =>
      holders.map((holder) => grantOf(holder, stored.principal));

    if (stored.discard) {
      await this.revokeTokens({
        tokens,
        keepShared: stored.discard.keepShared,
      });
    }

    const settled = {
      ready: grants(stored.ready),
      ...(account && { account }),
    };
    if (!stored.relink) return settled;

    const url = await this.storeLink(
      stored.relink.scopes,
      { replaces: stored.relink.replaces },
      account?.name,
    );
    return { ...settled, relink: { url, grants: grants(stored.unready) } };
  }

  /** Hands the link back for the human to retry at, which the proposals waiting on it already hold. */
  public async reopenLink(state: string): Promise<Relink | undefined> {
    if (this.settling.delete(state)) return undefined;

    const abandoned = await this.channel.abandonLink(
      this.settings.provider,
      state,
    );

    return abandoned.status === "reopened"
      ? { url: abandoned.url, grants: [] }
      : undefined;
  }

  public async readToken(holder: ConnectionHolder, name: string) {
    const deadline = Date.now() + leaseWaitMs;

    while (true) {
      const lease = await this.channel.leaseToken(this.holderOf(holder), name);
      if (lease.status === "fresh") return lease.accessToken;

      if (lease.status === "refresh") {
        const accessToken = await this.refresh(holder, name, lease);
        if (accessToken !== undefined) return accessToken;
      } else {
        await this.waitOutLease(lease.retryAfterMs, deadline);
      }
    }
  }

  public async readAccount(holder: ConnectionHolder) {
    return (await this.channel.readAccount(this.holderOf(holder))) ?? undefined;
  }

  public async release(holder: ConnectionHolder) {
    let delayMs = firstReleaseDelayMs;

    while (true) {
      const released = await this.channel.release(this.holderOf(holder));
      if (released.status === "released") {
        return this.revokeTokens(released.revoke);
      }

      await sleep(delayMs, undefined, { ref: false });
      if (!this.binding.isBound()) return;

      delayMs = Math.min(delayMs * 2, maxReleaseDelayMs);
    }
  }

  /** Does nothing, since the relay itself moves a completed task's grant to the subscription the task starts. */
  public async handOver() {}

  public async revoke(principal: string, accountId?: string) {
    const reason = "The executor removed the connection";
    const { revoke, holders, revoked } = await this.channel.revoke(
      this.settings.provider,
      principal,
      accountId,
    );
    const grants = revoked ?? [{ revoke, holders, account: null }];

    for (const grant of grants) {
      if (!grant.revoke) continue;

      await this.close({
        principal,
        reason,
        holders: grant.holders,
        ...(grant.account && { account: grant.account }),
      });
      await this.revokeTokens(grant.revoke);
    }
  }

  public async revokeAccount(revocation: AccountRevocation) {
    const revoked = await this.channel.revokeAccount(
      this.settings.provider,
      revocation,
    );

    await Promise.all(
      revoked.map(({ principal, holders, account }) =>
        this.close({
          principal,
          reason: revocation.reason,
          holders,
          ...(account && { account }),
        }),
      ),
    );
  }

  public listGrants() {
    return this.channel.listHolders(this.settings.provider);
  }

  private get channel() {
    return this.binding.reach().channel();
  }

  private holderOf({ requester, id }: ConnectionHolder) {
    return { requester, id, provider: this.settings.provider };
  }

  private waiting({ requester, id }: ConnectionHolder) {
    return { requester, id, requested: this.settings.requested };
  }

  /** Stores a link for `scopes`, minting it again for wider scopes while another instance's link wins the race. */
  private async storeLink(
    scopes: Record<string, string[]>,
    placement: Pick<LinkAuthorization, "holder" | "replaces" | "bound">,
    loginHint?: string,
  ): Promise<string> {
    const { provider, impliedScopes } = this.settings;
    const { state, verifier, url } = this.hooks.mintLink(
      scopes,
      loginHint,
      placement.bound,
    );

    const placed = await this.channel.storeLink({
      provider,
      state,
      verifier: verifier ?? null,
      scopes,
      url,
      impliedScopes,
      ...placement,
    });

    return placed.status === "linked"
      ? placed.url
      : this.storeLink(placed.scopes, placement, loginHint);
  }

  /** Refreshes under the lease, and returns undefined when another instance stored newer tokens first. */
  private async refresh(
    holder: ConnectionHolder,
    name: string,
    { refreshToken, version }: Refresh,
  ) {
    if (refreshToken === null)
      throw await this.lose(holder, missingRefreshToken);

    const refreshed = await this.hooks
      .refreshTokens(name, refreshToken)
      .catch(async (error: unknown) => {
        if (error instanceof LostGrantError) {
          throw await this.lose(holder, lostGrant);
        }

        // WARNING: the refresh's own failure is what the caller needs, and an unabandoned lease lapses anyway.
        await this.channel
          .abandonLease(this.holderOf(holder), version)
          .catch(() => undefined);
        throw error;
      });
    const stored = await this.channel.storeRefreshed(
      this.holderOf(holder),
      version,
      refreshed.tokens,
    );

    return stored ? refreshed.accessToken : undefined;
  }

  private async waitOutLease(retryAfterMs: number, deadline: number) {
    if (Date.now() + retryAfterMs > deadline) {
      throw new AgentJamError(
        `Another instance is still refreshing the ${this.settings.provider} token`,
      );
    }

    await sleep(retryAfterMs);
  }

  /** Reports the grant `holder` uses as lost, unless another instance already did, asking the human to connect it again for the work that held it. */
  private async lose(holder: ConnectionHolder, reason: string) {
    const { provider } = this.settings;
    const { principal, holders, account } = await this.channel.reportLost(
      this.holderOf(holder),
      reason,
    );
    const ended = await this.binding
      .reach()
      .requireAgain({ principal, reason, holders });

    if (ended.length > 0) {
      await this.close({
        principal,
        reason,
        holders: ended,
        ...(account && { account }),
      });
    }

    return ended.some((held) => isSameHolder(held, holder))
      ? new ConnectionRevokedError(provider, reason)
      : new AccessRequiredError(provider, reason);
  }

  /** Tells watchers and the requesters whose work held it about a grant the network stopped keeping at this instance's request. */
  private async close(revocation: Revocation) {
    this.binding.receiveRevocation(revocation);
    if (revocation.holders.length > 0) {
      await this.binding.reach().announce(revocation);
    }
  }

  private async revokeTokens(revocation: TokenRevocation | null) {
    if (!revocation) return;

    const { tokens, keepShared } = revocation;
    await retryRequest(
      () => this.hooks.revokeTokens(tokens, keepShared),
      revocationDelaysMs,
    );
  }
}
