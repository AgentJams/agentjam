import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { ConnectionHolder } from "../src/index.js";
import type { Account, Tokens } from "../src/providers.js";
import { agentNameHeader } from "../src/relay/endpoints.js";
import type { RevocationNotice } from "../src/relay/grantBook.js";
import { GrantBook } from "../src/relay/grantBook.js";
import type { ClosedGrant, OAuthHolder } from "../src/relay/grants.js";
import type { GrantReply } from "../src/relay/servedGrants.js";
import { answerGrantApi, answerGrantProxy } from "../src/relay/servedGrants.js";

type Scopes = Record<string, string[]>;

type Answer = [status: number, headers: Record<string, string>, body: unknown];

type Request = Record<string, unknown>;

type SeededGrant = {
  tokens?: Record<string, Tokens>;
  scopes?: Scopes;
  account?: Account | null;
  holders?: ConnectionHolder[];
  revokeOnEnd?: boolean;
};

/** A request the vault received, by the agent that sent it. */
export type VaultRequest = { path: string; agent: string; body: Request };

const apiPrefix = "/credentials/oauth/";

const proxyPrefix = "/proxy/oauth/";

const awaitKeyOf = (provider: string, { requester, id }: ConnectionHolder) =>
  JSON.stringify([provider, requester, id]);

const answerOf = ({ status, headers = {}, body }: GrantReply): Answer => [
  status,
  headers,
  body,
];

const ok = (data: unknown): Answer => [200, {}, { data }];

const failed = (status: number, message: string): Answer => [
  status,
  {},
  { error: { message } },
];

/**
 * Holds OAuth grants as the network does, behind the gateway's `/credentials/oauth` routes and the proxy's `/oauth`
 * routes, while letting a test inject the faults a real network shows. Each requester acts for the human
 * `guest:<requester>`, and every holder counts as work the executor runs.
 */
export class FakeOAuthVault {
  /** The only API key the vault answers, so requests left over from another test's agents never reach it. */
  public readonly apiKey = `agent-key-${randomUUID()}`;
  public readonly received: VaultRequest[] = [];
  /** Answers the next token requests with `busy`, asking to retry after each of these delays in turn. */
  public readonly busy: number[] = [];
  /** Answers the next links with `mint` for these scopes in turn, as when another instance's link became current first. */
  public readonly racing: Scopes[] = [];
  /** Answers this many of the next releases with `open`, as while the relay still holds the work open. */
  public held = 0;
  /** Fails this many of the next grant requests, as when the network can't be reached. */
  public unreachable = 0;
  /** Stores these tokens, as another instance's refresh would, just before the next refresh stores its own. */
  public staleTokens: Tokens | undefined;
  /** Tells the executor's live sessions about each grant the vault revokes. */
  public onRevoked: (agent: string, notice: RevocationNotice) => void =
    () => {};
  /** The holders of each grant the provider lost, whose work the relay keeps waiting on its human to connect again. */
  private readonly awaiting = new Set<string>();
  private readonly book = new GrantBook(
    (_executor, holder) => ({
      principal: `guest:${holder.requester}`,
      awaiting: [...this.awaiting]
        .map((key) => JSON.parse(key) as [string, string, string])
        .filter(
          ([, requester, id]) =>
            requester === holder.requester && id === holder.id,
        )
        .map(([provider]) => provider),
    }),
    (agent, notice) => this.onRevoked(agent, notice),
  );

  /** The paths of the requests received, in order. */
  public get paths() {
    return this.received.map(({ path }) => path);
  }

  /** Stores a grant of `agent`'s as if `requester`'s human had connected, held by each of `holders`. */
  public async storeGrant(
    provider: string,
    requester: string,
    {
      tokens = { default: { accessToken: "access-1" } },
      scopes = {},
      account = null,
      holders = [],
      revokeOnEnd = false,
    }: SeededGrant,
    agent = "inbox",
  ) {
    const channel = this.book.channelFor(agent);
    const seed = { requester, id: `seed-${randomUUID()}`, provider };
    const state = `${provider}.${randomUUID()}`;

    await channel.storeLink({
      provider,
      state,
      verifier: null,
      scopes,
      url: `https://${provider}.example/authorize?state=${state}`,
      impliedScopes: {},
      holder: { ...seed, requested: {} },
      bound: true,
    });
    await channel.consumeLink(provider, state);
    await channel.storeGrant({
      provider,
      state,
      tokens,
      scopes,
      account,
      revokeOnEnd,
    });

    const none = { requested: {}, impliedScopes: {} };
    for (const holder of holders) {
      await channel.pin({ ...holder, provider }, account?.id ?? "", none);
    }

    await channel.release(seed);
  }

  /** Lists the accounts `requester`'s human connected with `provider` for `agent`. */
  public listAccounts(provider: string, requester: string, agent = "inbox") {
    return this.book
      .channelFor(agent)
      .listAccounts({ requester, id: "any", provider });
  }

  public async answer(
    method: string,
    url: string,
    headers: IncomingHttpHeaders,
    body: Request,
  ): Promise<Answer | undefined> {
    const { pathname, searchParams } = new URL(url, "http://vault.test");
    const isApi = pathname.startsWith(apiPrefix);
    if (!isApi && !pathname.startsWith(proxyPrefix)) return undefined;

    const name = headers[agentNameHeader];
    if (
      typeof name !== "string" ||
      headers.authorization !== `Bearer ${this.apiKey}`
    ) {
      return failed(401, "Use the agent's API key");
    }

    const agent = decodeURIComponent(name);
    const request = method === "GET" ? Object.fromEntries(searchParams) : body;
    this.received.push({ path: pathname, agent, body: request });

    const prefix = isApi ? apiPrefix : proxyPrefix;
    const route = `${method} ${pathname.slice(prefix.length)}`;
    const injected = await this.injectFault(route, agent, request);
    if (injected) return injected;

    const channel = this.book.channelFor(agent);
    const reply = isApi
      ? await answerGrantApi(channel, route, request, searchParams)
      : await answerGrantProxy(channel, route, request);
    if (route === "POST grants/lost" && reply.status === 200) {
      this.recordAwaiting(String(request.provider), reply);
    }

    return answerOf(reply);
  }

  private async injectFault(
    route: string,
    agent: string,
    request: Request,
  ): Promise<Answer | undefined> {
    switch (route) {
      case "POST token": {
        const delay = this.busy.shift();

        return delay === undefined
          ? undefined
          : [200, {}, { status: "busy", retryAfterMs: delay }];
      }
      case "POST authorizations": {
        const raced = this.racing.shift();

        return raced ? ok({ status: "mint", scopes: raced }) : undefined;
      }
      case "POST release": {
        if (this.held === 0) return undefined;

        this.held -= 1;

        return [200, {}, { status: "open" }];
      }
      case "POST grants": {
        if (this.unreachable === 0) return undefined;

        this.unreachable -= 1;

        return failed(503, "The vault is unreachable");
      }
      case "POST grants/refreshed": {
        if (!this.staleTokens) return undefined;

        const holder = request as OAuthHolder & { version: number };
        await this.book
          .channelFor(agent)
          .storeRefreshed(holder, holder.version, {
            default: this.staleTokens,
          });
        this.staleTokens = undefined;

        return undefined;
      }
      default:
        return undefined;
    }
  }

  private recordAwaiting(provider: string, reply: GrantReply) {
    const { data } = reply.body as { data: ClosedGrant };
    for (const holder of data.holders) {
      this.awaiting.add(awaitKeyOf(provider, holder));
    }
  }
}
