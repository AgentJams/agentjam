import {
  AccessRequiredError,
  AgentJamError,
  ConnectionRevokedError,
  RequestRefusedError,
} from "../errors.js";
import type { Account, AccountRevocation, Tokens } from "../providers.js";
import type { ConnectionFetch } from "../types.js";
import type { ConnectionGrant } from "../vaults/vault.js";
import { UnknownStateError, unconnectedHolder } from "../vaults/vault.js";
import { agentNameHeader } from "./endpoints.js";
import type {
  AbandonedAuthorization,
  ClosedGrant,
  ConsumedAuthorization,
  DeniedAuthorization,
  GrantCoverage,
  GrantedAccount,
  IssuedGrant,
  LinkAuthorization,
  LinkPlacement,
  OAuthChannel,
  OAuthHolder,
  PinCoverage,
  ReleasedHolder,
  RevokedGrant,
  ScopeRequest,
  StoredGrant,
  TokenLease,
} from "./grants.js";
import { messageOf } from "./profiles.js";
import type { CredentialChannel, SecretGrant } from "./relay.js";

type ChannelSettings = {
  apiUrl: string;
  proxyUrl: string;
  apiKey: string;
  name: string;
};

/** Where a `RemoteOAuth` reaches a relay's grants, and the headers that name and authenticate its agent there. */
export type OAuthEndpoints = {
  apiUrl: string;
  proxyUrl: string;
  headers: Record<string, string>;
};

type GrantOutcome = { status: "ready" } | { status: "required"; url: string };

type Refusal = { error?: { message?: unknown } };

/** The header the proxy names its reason in when it refuses to send a request. */
export const refusalHeader = "x-agentjam-refusal";

const lostReasons = new Set(["missing_credential", "grant_closed"]);

const awaitedReason = "access_required";

const lostCredential = "The human's credential was deleted or expired";

const proxyPath = "/fetch";

const grantsPath = "credentials/oauth";

const authenticationHeadersOf = ({ apiKey, name }: ChannelSettings) => ({
  authorization: `Bearer ${apiKey}`,
  [agentNameHeader]: encodeURIComponent(name),
});

const failureOf = async (response: Response) => {
  const body = (await response.json().catch(() => ({}))) as Refusal;

  return typeof body.error?.message === "string"
    ? body.error.message
    : `The AgentJam API answered with ${response.status}`;
};

const holderOf = ({ requester, id, provider }: OAuthHolder) => ({
  requester,
  id,
  provider,
});

const refusalOf = async (
  provider: string,
  reason: string,
  response: Response,
) => {
  const body = (await response.json().catch(() => ({}))) as Refusal;
  const message =
    typeof body.error?.message === "string"
      ? body.error.message
      : `The credential proxy refused the request (${reason})`;

  if (lostReasons.has(reason)) {
    return new ConnectionRevokedError(provider, message);
  }

  return reason === awaitedReason
    ? new AccessRequiredError(provider, message)
    : new RequestRefusedError(provider, reason, message);
};

/** Reaches the OAuth grants a relay holds over HTTP, through its grant API and credential proxy. */
export class RemoteOAuth implements OAuthChannel {
  constructor(private readonly endpoints: OAuthEndpoints) {}

  public authorize(
    holder: OAuthHolder,
    { requested, impliedScopes }: ScopeRequest,
  ) {
    return this.post<GrantCoverage>(holder.provider, "authorize", {
      ...holderOf(holder),
      requested,
      impliedScopes,
    });
  }

  public listAccounts(holder: OAuthHolder) {
    return this.post<GrantedAccount[]>(
      holder.provider,
      "accounts",
      holderOf(holder),
    );
  }

  public pin(
    holder: OAuthHolder,
    account: string,
    { requested, impliedScopes }: ScopeRequest,
  ) {
    return this.post<PinCoverage>(holder.provider, "pin", {
      ...holderOf(holder),
      account,
      requested,
      impliedScopes,
    });
  }

  public storeLink(link: LinkAuthorization) {
    return this.post<LinkPlacement>(link.provider, "authorizations", link);
  }

  public consumeLink(provider: string, state: string) {
    return this.post<ConsumedAuthorization>(
      provider,
      "authorizations/consume",
      { provider, state },
    );
  }

  public async denyLink(provider: string, state: string) {
    const response = await this.send("authorizations/deny", {
      provider,
      state,
    });
    if (response.status === 404) throw new UnknownStateError();

    return this.read<DeniedAuthorization>(provider, response);
  }

  public abandonLink(provider: string, state: string) {
    return this.post<AbandonedAuthorization>(
      provider,
      "authorizations/abandoned",
      { provider, state },
    );
  }

  public storeGrant(grant: IssuedGrant) {
    return this.post<StoredGrant>(grant.provider, "grants", grant);
  }

  public leaseToken(holder: OAuthHolder, name: string) {
    return this.proxy<TokenLease>(holder.provider, "oauth/token", {
      ...holderOf(holder),
      token: name,
    });
  }

  public async storeRefreshed(
    holder: OAuthHolder,
    version: number,
    tokens: Record<string, Tokens>,
  ) {
    const response = await this.send("grants/refreshed", {
      ...holderOf(holder),
      version,
      tokens,
    });
    if (response.status === 409) return false;

    await this.read(holder.provider, response);
    return true;
  }

  public async abandonLease(holder: OAuthHolder, version: number) {
    await this.post(holder.provider, "grants/abandoned", {
      ...holderOf(holder),
      version,
    });
  }

  public reportLost(holder: OAuthHolder, reason: string) {
    return this.post<ClosedGrant>(holder.provider, "grants/lost", {
      ...holderOf(holder),
      reason,
    });
  }

  public async readAccount(holder: OAuthHolder) {
    const response = await this.send("grants/account", holderOf(holder));
    if (response.status === 404) {
      throw new ConnectionRevokedError(holder.provider, unconnectedHolder);
    }
    if (response.status === 409) {
      throw new AccessRequiredError(holder.provider, await failureOf(response));
    }

    return this.read<Account | null>(holder.provider, response);
  }

  public release(holder: OAuthHolder) {
    return this.proxy<ReleasedHolder>(
      holder.provider,
      "oauth/release",
      holderOf(holder),
    );
  }

  public revoke(provider: string, principal: string, account?: string) {
    return this.proxy<RevokedGrant>(provider, "oauth/revoke", {
      provider,
      principal,
      ...(account !== undefined && { account }),
    });
  }

  public async revokeAccount(
    provider: string,
    { id, subject, reason }: AccountRevocation,
  ) {
    const { revoked } = await this.post<{ revoked: ClosedGrant[] }>(
      provider,
      "accounts/revoke",
      { provider, id, ...(subject !== undefined && { subject }), reason },
    );

    return revoked;
  }

  public async listHolders(provider: string): Promise<ConnectionGrant[]> {
    const query = new URLSearchParams({ provider });
    const response = await this.send(`holders?${query.toString()}`);
    const holders = await this.read<ConnectionGrant[]>(provider, response);

    return holders.map(({ requester, id, principal }) => ({
      requester,
      id,
      principal,
    }));
  }

  private async post<T>(provider: string, path: string, body: object) {
    return this.read<T>(provider, await this.send(path, body));
  }

  private send(path: string, body?: object) {
    return fetch(`${this.endpoints.apiUrl}/${grantsPath}/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        ...this.endpoints.headers,
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  }

  private async read<T>(provider: string, response: Response): Promise<T> {
    if (!response.ok) {
      throw new AgentJamError(
        `Couldn't reach the ${provider} grant: ${await failureOf(response)}`,
      );
    }

    const { data } = (await response.json()) as { data: T };
    return data;
  }

  private async proxy<T>(provider: string, path: string, body: object) {
    const response = await fetch(`${this.endpoints.proxyUrl}/${path}`, {
      method: "POST",
      headers: {
        ...this.endpoints.headers,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const reason = response.headers.get(refusalHeader);
    if (reason !== null) throw await refusalOf(provider, reason, response);

    if (!response.ok) {
      throw new AgentJamError(
        `Couldn't reach the ${provider} grant: ${await failureOf(response)}`,
      );
    }

    return (await response.json()) as T;
  }
}

/** Reaches the credentials the AgentJam platform holds for secret connections and OAuth grants, through its API and credential proxy. */
export class RemoteCredentials implements CredentialChannel {
  public readonly oauth: OAuthChannel;

  constructor(private readonly settings: ChannelSettings) {
    this.oauth = new RemoteOAuth({
      apiUrl: settings.apiUrl,
      proxyUrl: settings.proxyUrl,
      headers: authenticationHeadersOf(settings),
    });
  }

  public async authorize(grant: SecretGrant) {
    const outcome = await this.post<GrantOutcome>("credentials/grants", grant);

    return outcome.status === "required" ? outcome.url : undefined;
  }

  public async release(grant: SecretGrant) {
    await this.post("credentials/grants/release", grant);
  }

  public async config(grant: SecretGrant) {
    const config = await this.post<Record<string, string> | null>(
      "credentials/grants/config",
      grant,
    );
    if (!config)
      throw new ConnectionRevokedError(grant.provider, lostCredential);

    return config;
  }

  public async fetch(
    grant: SecretGrant,
    ...[input, init = {}]: Parameters<ConnectionFetch>
  ) {
    const source = input instanceof Request ? input : undefined;
    const target = input instanceof Request ? input.url : input.toString();
    const headers = new Headers(init.headers ?? source?.headers);
    const body = init.body ?? source?.body ?? null;
    const added = this.proxyHeadersOf(grant, target);

    for (const [name, value] of Object.entries(added)) headers.set(name, value);

    const response = await fetch(`${this.settings.proxyUrl}${proxyPath}`, {
      method: init.method ?? source?.method ?? "GET",
      headers,
      body,
      redirect: "manual",
      signal: init.signal ?? source?.signal ?? null,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    });

    const reason = response.headers.get(refusalHeader);
    if (reason === null) return response;

    throw await refusalOf(grant.provider, reason, response);
  }

  private proxyHeadersOf(
    { requester, id, provider }: SecretGrant,
    target: string,
  ) {
    return {
      ...authenticationHeadersOf(this.settings),
      "x-agentjam-requester": requester,
      "x-agentjam-holder": id,
      "x-agentjam-provider": provider,
      "x-agentjam-target": target,
    };
  }

  private async post<T>(
    path: string,
    { requester, id, provider }: SecretGrant,
  ): Promise<T> {
    const response = await fetch(`${this.settings.apiUrl}/${path}`, {
      method: "POST",
      headers: {
        ...authenticationHeadersOf(this.settings),
        "content-type": "application/json",
      },
      body: JSON.stringify({ requester, id, provider }),
    });

    if (!response.ok) {
      const message = await messageOf(response);
      throw new AgentJamError(
        `Couldn't reach the ${provider} credential: ${message}`,
      );
    }

    const { data } = (await response.json()) as { data: T };

    return data;
  }
}
