import { Method, Receipt, z } from "mppx";
import { Mppx } from "mppx/server/core";
import { stripe } from "mppx/stripe/server/spt";
import { Methods as TempoMethods } from "mppx/tempo";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { agentNameHeader } from "../src/relay/endpoints.js";
import type { AutoReloadSettings, CreditAccount } from "../src/types.js";

type TopUp = { amountCents: number; agent: string };

type Reload = { settings: AutoReloadSettings; token: string; agent: string };

const TOKEN_EXPIRY = "2027-11-01T00:00:00.000Z";

const subscription = Method.from({
  name: "stripe",
  intent: "subscription",
  schema: {
    credential: { payload: z.object({ spt: z.string() }) },
    request: z.object({
      amount: z.string(),
      currency: z.string(),
      periodCount: z.string(),
      periodUnit: z.enum(["day", "week", "month"]),
      subscriptionExpires: z.optional(z.string()),
      methodDetails: z.object({ networkId: z.string() }),
    }),
  },
});

const secretKey = "a-test-secret-that-is-at-least-32-bytes";

const networkId = "profile_test";

const TOPUP_MINIMUM = 500;

const PATH_USD = "0x20c0000000000000000000000000000000000000";

const DEPOSIT = "0x2222222222222222222222222222222222222222";

const toRequest = async (message: IncomingMessage, url: string) => {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk as Buffer);

  return new Request(new URL(message.url ?? "/", url), {
    method: message.method ?? "GET",
    headers: message.headers as Record<string, string>,
    body: Buffer.concat(chunks).toString(),
  });
};

/**
 * An in-process stand-in for the gateway's `POST /payments/credits` and `POST /payments/credits/auto-reload`, settling MPP credentials through a
 * fake Stripe that accepts each shared payment token up to `tokenLimit` times.
 */
export class FakePaymentGateway {
  /** The shared payment token behind each PaymentIntent, in order. */
  public readonly tokens: string[] = [];
  /** The stablecoin transfers that bought credits, by transaction hash, in order. */
  public readonly transfers: string[] = [];
  /** The credit top-ups bought, in order. */
  public readonly purchases: TopUp[] = [];
  /** The recurring tokens granted to fund auto-reload, in order. */
  public readonly reloads: Reload[] = [];
  /** Cents the gateway asks for on top of each top-up. */
  public overcharge = 0;
  public tokenLimit = Number.POSITIVE_INFINITY;
  /** Whether top-ups can be paid in stablecoin, alone below the card minimum and beside cards above it. */
  public stablecoin = false;
  /** A message to refuse every purchase with as a 400 without a reason. */
  public refusal: string | undefined;
  /** Refuses every purchase with this claim link, as for an unclaimed guest. */
  public claimUrl: string | undefined;
  /** Refuses every purchase as for an agent whose owner hasn't verified their email. */
  public unverified = false;
  private readonly uses = new Map<string, number>();
  private readonly card = stripe.spt({
    client: {
      paymentIntents: {
        create: async (parameters: { shared_payment_granted_token: string }) =>
          this.createIntent(parameters.shared_payment_granted_token),
      },
    } as never,
    networkId,
    paymentMethodTypes: ["card"],
    decimals: 2,
  });
  private readonly coin = Method.toServer(TempoMethods.charge, {
    defaults: { currency: PATH_USD, decimals: 6, recipient: DEPOSIT },
    verify: async ({ credential }) => {
      const { payload } = credential;
      if (payload.type !== "hash") throw new Error("Only pushed transfers");

      this.transfers.push(payload.hash);
      return Receipt.from({
        method: "tempo",
        status: "success",
        timestamp: new Date().toISOString(),
        reference: payload.hash,
      });
    },
  });
  private readonly mppx = Mppx.create({
    methods: [this.coin, this.card],
    secretKey,
    realm: "agentjam",
    requiresAuth: true,
  });
  private granted: string | undefined;
  private readonly subscriber = Mppx.create({
    methods: [
      Method.toServer(subscription, {
        verify: async ({ credential }) => {
          this.granted = credential.payload.spt;
          return Receipt.from({
            method: "stripe",
            status: "success",
            timestamp: new Date().toISOString(),
            reference: credential.payload.spt,
          });
        },
      }),
    ],
    secretKey,
    realm: "agentjam",
    requiresAuth: true,
  });
  private constructor(
    private readonly server: Server,
    private readonly keys: Set<string>,
  ) {}

  /** Starts a gateway that accepts the given API keys. */
  public static async start(keys: string[]) {
    const server = createServer();
    const gateway = new FakePaymentGateway(server, new Set(keys));

    server.on("request", (message, response) => {
      void toRequest(message, gateway.url)
        .then((request) => gateway.handle(request))
        .then(async (reply) => {
          response.writeHead(reply.status, Object.fromEntries(reply.headers));
          response.end(await reply.text());
        });
    });
    server.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));

    return gateway;
  }

  public get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  public async stop() {
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(request: Request) {
    const authorization = request.headers.get("authorization") ?? "";
    if (!this.keys.has(authorization.replace(/^Bearer /, ""))) {
      return Response.json({ success: false }, { status: 401 });
    }
    if (this.refusal) {
      return Response.json(
        { success: false, data: { message: this.refusal } },
        { status: 400 },
      );
    }

    if (this.unverified) {
      const data = { message: "Verify first", code: "email_unverified" };
      return Response.json({ success: false, data }, { status: 403 });
    }

    if (this.claimUrl) {
      const data = {
        message: "Guest",
        reason: "unclaimed",
        claimUrl: this.claimUrl,
      };
      return Response.json({ success: false, data }, { status: 403 });
    }

    switch (new URL(request.url).pathname) {
      case "/payments/credits":
        return this.topUp(request);

      case "/payments/credits/auto-reload":
        return this.subscribe(request);

      default:
        return Response.json({ success: false }, { status: 404 });
    }
  }

  private async subscribe(request: Request) {
    const settings = (await request.clone().json()) as AutoReloadSettings;
    const { limitCents, period } = settings;
    const result = await this.subscriber.subscription({
      amount: String(limitCents + this.overcharge),
      currency: "usd",
      description: "AgentJam credits auto-reload",
      periodCount: String(period.count),
      periodUnit: period.unit,
      methodDetails: { networkId },
    })(request);
    if (result.status === 402) return result.challenge;

    const agent = decodeURIComponent(
      request.headers.get(agentNameHeader) ?? "",
    );
    this.reloads.push({ settings, token: this.granted!, agent });
    const { thresholdCents, amountCents } = settings;

    return result.withReceipt(
      Response.json({
        success: true,
        data: this.account({
          enabled: true,
          thresholdCents,
          amountCents,
          source: {
            kind: "token",
            grantedBy: agent,
            limitCents,
            period,
            expiresAt: TOKEN_EXPIRY,
          },
        }),
      }),
    );
  }

  private account(autoReload: CreditAccount["autoReload"]): CreditAccount {
    const balanceCents = this.purchases.reduce(
      (total, purchase) => total + purchase.amountCents,
      0,
    );

    return {
      currency: "usd",
      balanceCents,
      reservedCents: 0,
      availableCents: balanceCents,
      autoReload,
      reloadFailure: null,
      spendingCapCents: 10_000,
      monthSpent: { agentsCents: 1_200, chatCents: 300 },
    };
  }

  private async topUp(request: Request) {
    const { amountCents } = (await request.clone().json()) as {
      amountCents: number;
    };
    if (amountCents < TOPUP_MINIMUM && !this.stablecoin) {
      return Response.json(
        {
          success: false,
          data: {
            message:
              "Cards can't buy less than $5 of credits, so pay in stablecoin",
            reason: "below_card_minimum",
          },
        },
        { status: 400 },
      );
    }

    const options = {
      amount: ((amountCents + this.overcharge) / 100).toFixed(2),
      description: "AgentJam credits",
    };
    const card = [this.card, { ...options, currency: "usd" }] as const;
    const coin = [
      this.coin,
      { ...options, currency: PATH_USD, decimals: 6, recipient: DEPOSIT },
    ] as const;
    const offer = () => {
      if (!this.stablecoin) return this.mppx.compose(card);
      if (amountCents < TOPUP_MINIMUM) return this.mppx.compose(coin);
      return this.mppx.compose(coin, card);
    };
    const result = await offer()(request);
    if (result.status === 402) return result.challenge;

    const agent = decodeURIComponent(
      request.headers.get(agentNameHeader) ?? "",
    );
    this.purchases.push({ amountCents, agent });

    return result.withReceipt(
      Response.json({ success: true, data: this.account(null) }),
    );
  }

  private createIntent(token: string) {
    const uses = (this.uses.get(token) ?? 0) + 1;
    if (uses > this.tokenLimit) {
      throw new Error(`The shared payment token ${token} reached its limit`);
    }

    this.uses.set(token, uses);
    this.tokens.push(token);
    return { id: `pi_${token}_${uses}`, status: "succeeded" };
  }
}
