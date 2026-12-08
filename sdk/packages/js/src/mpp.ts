import { Challenge, Credential, Method, z } from "mppx";
import { Fetch, stripe, tempo } from "mppx/client";
import { PaymentRequiredError } from "./errors.js";
import type { Payments } from "./relay/payments.js";
import { type CreateToken, issueToken } from "./stripe.js";
import type { Period } from "./types.js";

export type { CreateToken };

/** A viem account, or the address of one, that holds USD stablecoin on Tempo, such as from Tempo Wallet, Privy, Kite Passport or AgentCash. */
export type StablecoinWallet = NonNullable<
  NonNullable<Parameters<typeof tempo.charge>[0]>["account"]
>;

/** What a recurring token must allow to reload the AgentJam Wallet. */
export type RecurringTokenRequest = {
  /** The most one period may charge, in cents. */
  amountCents: number;
  /** The currency the token charges in. */
  currency: string;
  /** How often the token's allowance resets. */
  period: Period;
  /** When the token stops being charged, if it ever does. */
  expiresAt: Date | undefined;
  /** The Stripe network business profile the token must be granted to. */
  networkId: string;
  /** What the token pays for, shown to the payer. */
  description: string | undefined;
};

/** Issues a recurring Stripe shared payment token, such as through Link, and resolves with its id. */
export type RecurringToken = (
  request: RecurringTokenRequest,
) => Promise<string>;

/** Options for `mppPayments()`. */
export type MppOptions = {
  /** Issues a recurring token that reloads the AgentJam Wallet whenever it runs low. */
  recurringToken?: RecurringToken | undefined;
};

/** Options for `stablecoinPayments()`. */
export type StablecoinOptions = {
  /** The wallet that pays for each top-up. */
  account: StablecoinWallet;
};

/** Options for `stripePayments()`: a Stripe secret key that issues the tokens, or your own `createToken`. */
export type StripeOptions = MppOptions & {
  /** The payment method saved on your Stripe account that pays, such as `pm_…`. */
  paymentMethod: string;
  /** A stablecoin wallet that pays instead of the card whenever the gateway takes stablecoin, including for top-ups under $5. */
  wallet?: StablecoinWallet | undefined;
} & (
    | {
        /** Your Stripe secret or restricted key, which issues a new shared payment token for each top-up. */
        apiKey: string | undefined;
      }
    | {
        /** Issues a new shared payment token for each top-up instead of the SDK. */
        createToken: CreateToken;
      }
  );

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

const subscribeWith = (recurringToken: RecurringToken) =>
  Method.toClient(subscription, {
    createCredential: async ({ challenge }) => {
      const { request, description } = challenge;
      const spt = await recurringToken({
        amountCents: Number(request.amount),
        currency: request.currency,
        period: {
          count: Number(request.periodCount),
          unit: request.periodUnit,
        },
        expiresAt: request.subscriptionExpires
          ? new Date(request.subscriptionExpires)
          : undefined,
        networkId: request.methodDetails.networkId,
        description,
      });

      return Credential.serialize({ challenge, payload: { spt } });
    },
  });

// Invariant: Tempo amounts are base units of a 6-decimal USD stablecoin, and Stripe amounts are cents.
const centsOf = ({ method, request }: Challenge.Challenge) => {
  const amount = Number(request.amount);
  return method === "tempo" ? amount / 10_000 : amount;
};

const unpayable = (offered: Challenge.Challenge[]) => {
  const kinds = [...new Set(offered.map(({ method }) => method))].join(", ");
  return new PaymentRequiredError(
    "payment_failed",
    `The gateway asks for ${kinds} payments, which none of your payment methods make`,
  );
};

const refusing =
  (methods: Method.AnyClient[]) =>
  async (input: string | URL | Request, init?: RequestInit) => {
    const response = await globalThis.fetch(input, init);
    if (response.status !== 402) return response;

    const offered = Challenge.fromResponseList(response);
    const payable = offered.some(({ method, intent }) =>
      methods.some(
        (client) => client.name === method && client.intent === intent,
      ),
    );
    if (offered.length > 0 && !payable) throw unpayable(offered);

    return response;
  };

const paying = (methods: Method.AnyClient[], check: (cents: number) => void) =>
  Fetch.from({
    methods,
    fetch: refusing(methods),
    maxPaymentRetries: 1,
    onChallenge: async (challenge, { createCredential }) => {
      check(centsOf(challenge));
      return createCredential();
    },
  });

const exactly = (amount: number) => (price: number) => {
  if (price !== amount) {
    throw new PaymentRequiredError(
      "payment_failed",
      `The gateway asks for ${price} cents, not the ${amount} you're paying`,
    );
  }
};

/**
 * Buys AgentJam credits over MPP, which fill the AgentJam Wallet that pays for tasks. Each payment asks
 * one of `methods` for a new credential, preferring the gateway's order, so `createToken` must return a new token every time.
 *
 * @param methods The mppx client methods that pay, such as `stripe.charge()` or `tempo.charge()` from `mppx/client`.
 * @param options How the wallet gets a recurring token for automatic reloads.
 * @returns The `payments` option for `connect()`.
 */
export const mppPayments = <method extends Method.AnyClient>(
  methods: method | method[],
  { recurringToken }: MppOptions = {},
): Payments => {
  const payers: Method.AnyClient[] = [methods].flat();
  const subscriber = recurringToken && [subscribeWith(recurringToken)];

  return {
    buy: (url, init, amountCents) =>
      paying(payers, exactly(amountCents))(url, init),
    subscribe:
      subscriber &&
      ((url, init, amountCents) =>
        paying(subscriber, exactly(amountCents))(url, init)),
  };
};

/**
 * Buys AgentJam credits over MPP in USD stablecoin on Tempo, which buys any amount from 1 cent.
 * The wallet must hold enough stablecoin to pay each top-up and its network fee.
 *
 * @param options The wallet that pays.
 * @returns The `payments` option for `connect()`.
 */
export const stablecoinPayments = ({ account }: StablecoinOptions): Payments =>
  mppPayments(tempo.charge({ account }));

/**
 * Buys AgentJam credits over MPP with a card saved on your own Stripe account, issuing a new shared
 * payment token for each top-up with your secret key. Pass `createToken` instead of `apiKey` to
 * issue the tokens yourself, such as from a server that keeps the key. Pass a `wallet` to pay in stablecoin wherever the gateway takes it.
 *
 * @param options The payment method, how tokens are issued, an optional stablecoin wallet, and how the wallet gets a recurring token.
 * @returns The `payments` option for `connect()`.
 * @throws {AgentJamError} If `apiKey` is empty or isn't a Stripe secret or restricted key.
 */
export const stripePayments = ({
  paymentMethod,
  wallet,
  recurringToken,
  ...issuer
}: StripeOptions): Payments => {
  const createToken =
    "apiKey" in issuer
      ? issueToken({ apiKey: issuer.apiKey, paymentMethod })
      : issuer.createToken;
  const card = stripe.charge({ paymentMethod, createToken });

  return mppPayments(
    wallet ? [tempo.charge({ account: wallet }), card] : card,
    { recurringToken },
  );
};
