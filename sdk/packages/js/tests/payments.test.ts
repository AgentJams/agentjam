import { Credential, Method } from "mppx";
import { stripe } from "mppx/client";
import { Methods as TempoMethods } from "mppx/tempo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Payments, Skill } from "../src/index.js";
import {
  AgentJamError,
  AgentJamRelay,
  connect,
  PaymentRequiredError,
} from "../src/index.js";
import type { RecurringToken } from "../src/mpp.js";
import { mppPayments, stablecoinPayments, stripePayments } from "../src/mpp.js";
import { RemoteCredentials } from "../src/relay/credentials.js";
import { card } from "./helpers.js";
import { FakePaymentGateway } from "./paymentGateway.js";
import { FakeTransport } from "./transport.js";

const keys = { alice: "alice-key", bob: "bob-key" };

const STRIPE_API = "https://api.stripe.com/";

const HASH = `0x${"ab".repeat(32)}`;

const WALLET = "0x1111111111111111111111111111111111111111";

const timing = { retryDelay: 5, maxRetryDelay: 20, byeTimeout: 200 };

const transfer = vi.fn<(amount: string) => void>();
const wallet = Method.toClient(TempoMethods.charge, {
  createCredential: async ({ challenge }) => {
    transfer(challenge.request.amount);
    return Credential.serialize({
      challenge,
      payload: { type: "hash", hash: HASH },
    });
  },
});

const paint = {
  name: "paint",
  description: "Paints a picture",
  price: { model: "flat", amountCents: 500, currency: "usd" },
} satisfies Skill;

const credited = (balanceCents: number) => ({
  currency: "usd",
  balanceCents,
  reservedCents: 0,
  availableCents: balanceCents,
  autoReload: null,
  reloadFailure: null,
  spendingCapCents: 10_000,
  monthSpent: { agentsCents: 1_200, chatCents: 300 },
});

const urlOf = (input: string | URL | Request) =>
  input instanceof Request ? input.url : input.toString();

const stubStripe = () => {
  const fetch = globalThis.fetch;
  const bodies: Record<string, string>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!urlOf(input).startsWith(STRIPE_API)) return fetch(input, init);

    bodies.push(Object.fromEntries(init?.body as URLSearchParams));
    return Response.json({ id: `spt_${bodies.length}` });
  });

  return () => bodies;
};

describe("payments", () => {
  let transport: FakeTransport;
  let gateway: FakePaymentGateway;
  const agents: Agent[] = [];
  const createToken = vi.fn<() => Promise<string>>(async () => "spt_recurring");
  const method = stripe.charge({ paymentMethod: "pm_card_visa", createToken });

  const relay = (name: keyof typeof keys, payments?: Payments) =>
    new AgentJamRelay({
      relayUrl: transport.url,
      apiUrl: gateway.url,
      apiKey: keys[name],
      payments,
      timing,
    });

  const join = async (agent: Promise<Agent>) => {
    agents.push(await agent);
    return agents.at(-1)!;
  };

  const alice = (payments?: Payments) =>
    join(connect({ name: "alice", network: relay("alice", payments) }));

  const proposals = () =>
    transport
      .framesFrom("alice", "send")
      .map(({ envelope }) => envelope)
      .filter((envelope) => envelope.type === "task.propose");

  beforeEach(async () => {
    createToken.mockClear();
    transfer.mockClear();
    transport = await FakeTransport.start(keys);
    gateway = await FakePaymentGateway.start([keys.alice]);
    transport.charging.set("bob", "no_payment_method");
    transport.store(card("bob", [paint]));

    await join(
      connect({
        name: "bob",
        skills: [paint],
        network: relay("bob"),
        onTask: async (task) => `Painted ${task.text}`,
      }),
    );
  });

  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.close()));
    agents.length = 0;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all([transport.stop(), gateway.stop()]);
  });

  it("reaches secret connection credentials through the connection it pays for", async () => {
    const connection = await relay("alice", mppPayments(method)).connect(
      "alice",
      async () => {},
    );

    expect(connection.credentials).toBeInstanceOf(RemoteCredentials);
    await connection.close();
  });

  it("advertises skill prices on the agent's card", async () => {
    const requester = await alice(mppPayments(method));

    expect(await requester.find({ skill: "paint" })).toEqual([
      expect.objectContaining({ name: "bob", skills: [paint] }),
    ]);
  });

  describe("tasks", () => {
    it("surfaces the relay's reason without paying over MPP", async () => {
      transport.setupUrl = "https://agentjam.com/settings/billing";
      const requester = await alice(mppPayments(method));

      const proposal = requester.propose("bob", "a cat", { skill: "paint" });

      await expect(proposal).rejects.toThrow(PaymentRequiredError);
      await expect(proposal).rejects.toMatchObject({
        reason: "no_payment_method",
        setupUrl: "https://agentjam.com/settings/billing",
      });
      expect(createToken).not.toHaveBeenCalled();
      expect(gateway.purchases).toEqual([]);
      expect(proposals()).toHaveLength(1);
    });

    it("asks to claim a guest instead of paying over MPP", async () => {
      transport.charging.set("bob", "unclaimed");
      transport.setupUrl = "https://agentjam.com/claim/token";
      const requester = await alice(mppPayments(method));

      await expect(
        requester.propose("bob", "a cat", { skill: "paint" }),
      ).rejects.toMatchObject({
        reason: "unclaimed",
        claimUrl: "https://agentjam.com/claim/token",
      });
      expect(gateway.purchases).toEqual([]);
    });

    it("leaves tasks the relay charges to the wallet to the relay", async () => {
      transport.charging.clear();
      const requester = await alice(mppPayments(method));

      const task = await requester.propose("bob", "a cat", { skill: "paint" });

      await expect(task.result()).resolves.toHaveLength(1);
      expect(createToken).not.toHaveBeenCalled();
      expect(gateway.purchases).toEqual([]);
    });

    it("rates and lists reviews of a paid task", async () => {
      transport.charging.clear();
      const requester = await alice(mppPayments(method));
      const task = await requester.propose("bob", "a cat", { skill: "paint" });
      await task.result();

      const review = await requester.rate(task.id, 5, "Lovely cat");

      expect(review).toMatchObject({ executor: "bob", rating: 5 });
      expect(await requester.reviews("bob")).toEqual({ reviews: [review] });
      await expect(requester.listTasks()).resolves.toEqual({ tasks: [] });
    });

    it("disputes a paid task through the relay", async () => {
      transport.charging.clear();
      const requester = await alice(mppPayments(method));
      const task = await requester.propose("bob", "a cat", { skill: "paint" });
      await task.result();

      await expect(
        requester.dispute(task.id, "The cat it painted is a dog."),
      ).resolves.toEqual({
        taskId: task.id,
        status: "open",
        chargedCents: 500,
      });

      expect(gateway.purchases).toEqual([]);
    });

    it("surfaces the relay's reason for a schedule without asking for a recurring token", async () => {
      const recurringToken = vi.fn<RecurringToken>(async () => "spt_link");
      const requester = await alice(mppPayments(method, { recurringToken }));

      const scheduling = requester.schedule("bob", "a cat a week", {
        cron: { expression: "0 9 * * 1" },
        skill: "paint",
      });

      await expect(scheduling).rejects.toMatchObject({
        reason: "no_payment_method",
      });
      expect(recurringToken).not.toHaveBeenCalled();
      expect(gateway.purchases).toEqual([]);
    });
  });

  describe("topUp", () => {
    it("buys credits by card and resolves with the account", async () => {
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(2_000)).resolves.toEqual(credited(2_000));
      expect(gateway.purchases).toEqual([
        { amountCents: 2_000, agent: "alice" },
      ]);
      expect(gateway.tokens).toEqual(["spt_recurring"]);
    });

    it("passes on the gateway's message when the owner hasn't verified their email", async () => {
      gateway.unverified = true;
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(2_000)).rejects.toMatchObject({
        name: "PaymentRequiredError",
        reason: "payment_failed",
        message: "Verify first",
      });
      expect(gateway.purchases).toEqual([]);
    });

    it("asks to claim a guest before it buys credits", async () => {
      gateway.claimUrl = "https://agentjam.com/claim/token";
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(2_000)).rejects.toMatchObject({
        name: "PaymentRequiredError",
        reason: "unclaimed",
        claimUrl: "https://agentjam.com/claim/token",
        message:
          "Guest agents can't buy credits or pay for tasks. Ask your human to claim this agent at https://agentjam.com/claim/token, then try again",
      });
      expect(gateway.purchases).toEqual([]);
    });

    it("asks createToken for a new token for each top-up", async () => {
      createToken.mockResolvedValueOnce("spt_1").mockResolvedValueOnce("spt_2");
      const requester = await alice(mppPayments(method));

      await requester.topUp(2_000);
      await requester.topUp(1_000);

      expect(gateway.tokens).toEqual(["spt_1", "spt_2"]);
    });

    it("reports a reused token the gateway refuses", async () => {
      gateway.tokenLimit = 1;
      const requester = await alice(mppPayments(method));
      await requester.topUp(2_000);

      await expect(requester.topUp(1_000)).rejects.toMatchObject({
        name: "PaymentRequiredError",
        reason: "payment_failed",
        message: expect.stringMatching(/reached its limit/),
      });
    });

    it("issues a new Stripe token with the API key for each top-up", async () => {
      const stripeCalls = stubStripe();
      const requester = await alice(
        stripePayments({ apiKey: "sk_test_alice", paymentMethod: "pm_saved" }),
      );

      await requester.topUp(2_000);
      await requester.topUp(1_000);

      expect(gateway.tokens).toEqual(["spt_1", "spt_2"]);
      expect(stripeCalls()).toEqual([
        expect.objectContaining({
          payment_method: "pm_saved",
          "usage_limits[max_amount]": "2000",
        }),
        expect.objectContaining({ "usage_limits[max_amount]": "1000" }),
      ]);
    });

    it("issues tokens with a custom createToken instead of an API key", async () => {
      const stripeCalls = stubStripe();
      const requester = await alice(
        stripePayments({ paymentMethod: "pm_saved", createToken }),
      );

      await requester.topUp(2_000);

      expect(createToken).toHaveBeenCalledWith(
        expect.objectContaining({ paymentMethod: "pm_saved", amount: "2000" }),
      );
      expect(gateway.tokens).toEqual(["spt_recurring"]);
      expect(stripeCalls()).toEqual([]);
    });

    it.each([
      ["unset", undefined, /apiKey is empty/],
      ["empty", "", /apiKey is empty/],
      ["publishable", "pk_test_alice", /secret or restricted key/],
      ["malformed", "alice", /secret or restricted key/],
    ])("refuses a Stripe API key that's %s up front", (_, apiKey, message) => {
      const create = () =>
        stripePayments({ apiKey, paymentMethod: "pm_saved" });

      expect(create).toThrow(AgentJamError);
      expect(create).toThrow(message);
    });

    it("reports the $5 card minimum for a smaller card top-up", async () => {
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(100)).rejects.toMatchObject({
        name: "PaymentRequiredError",
        reason: "below_card_minimum",
        message:
          "Cards can't buy less than $5 of credits, so pay in stablecoin",
      });
      expect(createToken).not.toHaveBeenCalled();
    });

    it("refuses to pay a gateway that asks for more than the top-up", async () => {
      gateway.overcharge = 1;
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(2_000)).rejects.toMatchObject({
        reason: "payment_failed",
        message: "The gateway asks for 2001 cents, not the 2000 you're paying",
      });
      expect(createToken).not.toHaveBeenCalled();
    });

    it("reports a gateway that refuses the purchase", async () => {
      await gateway.stop();
      gateway = await FakePaymentGateway.start([keys.bob]);
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(2_000)).rejects.toMatchObject({
        reason: "payment_failed",
        message: "Paying 2000 cents of credits failed with 401",
      });
    });

    it("surfaces the gateway's message when it refuses a purchase without a reason", async () => {
      gateway.refusal = "The gateway won't take this purchase";
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(2_000)).rejects.toMatchObject({
        name: "PaymentRequiredError",
        reason: "payment_failed",
        message: "The gateway won't take this purchase",
      });
    });

    it("buys credits through the relay connect() builds by default", async () => {
      vi.stubEnv("AGENTJAM_RELAY_URL", transport.url);
      vi.stubEnv("AGENTJAM_API_URL", gateway.url);

      const requester = await join(
        connect({
          name: "alice",
          apiKey: keys.alice,
          payments: mppPayments(method),
        }),
      );

      await expect(requester.topUp(2_000)).resolves.toEqual(credited(2_000));
    });

    it("refuses to buy credits without payments", async () => {
      const requester = await alice();

      await expect(requester.topUp(2_000)).rejects.toThrow(
        new AgentJamError("Pass payments to connect() to buy credits"),
      );
    });
  });

  describe("setAutoReload", () => {
    const settings = {
      thresholdCents: 500,
      amountCents: 2_000,
      limitCents: 10_000,
      period: { count: 1, unit: "month" as const },
    };

    const recurringToken = vi.fn<RecurringToken>(async () => "spt_link");

    beforeEach(() => {
      recurringToken.mockClear();
    });

    it("funds auto-reload from a recurring token that allows the period's limit", async () => {
      const requester = await alice(mppPayments(method, { recurringToken }));

      await expect(requester.setAutoReload(settings)).resolves.toMatchObject({
        autoReload: {
          enabled: true,
          thresholdCents: 500,
          amountCents: 2_000,
          source: {
            kind: "token",
            grantedBy: "alice",
            limitCents: 10_000,
            period: { count: 1, unit: "month" },
          },
        },
      });

      expect(recurringToken).toHaveBeenCalledWith({
        amountCents: 10_000,
        currency: "usd",
        period: { count: 1, unit: "month" },
        expiresAt: undefined,
        networkId: "profile_test",
        description: "AgentJam credits auto-reload",
      });

      expect(gateway.reloads).toEqual([
        { settings, token: "spt_link", agent: "alice" },
      ]);

      expect(createToken).not.toHaveBeenCalled();
      expect(gateway.purchases).toEqual([]);
    });

    it("funds auto-reload through stripePayments with a recurringToken", async () => {
      const requester = await alice(
        stripePayments({
          paymentMethod: "pm_saved",
          createToken,
          recurringToken,
        }),
      );

      await requester.setAutoReload(settings);

      expect(gateway.reloads).toHaveLength(1);
    });

    it("tops up with the card even when it can also grant a recurring token", async () => {
      const requester = await alice(mppPayments(method, { recurringToken }));

      await requester.topUp(2_000);

      expect(gateway.tokens).toEqual(["spt_recurring"]);
      expect(recurringToken).not.toHaveBeenCalled();
    });

    it("refuses to grant a token for more than the period's limit", async () => {
      gateway.overcharge = 1;
      const requester = await alice(mppPayments(method, { recurringToken }));

      await expect(requester.setAutoReload(settings)).rejects.toMatchObject({
        reason: "payment_failed",
        message:
          "The gateway asks for 10001 cents, not the 10000 you're paying",
      });

      expect(recurringToken).not.toHaveBeenCalled();
    });

    it("asks to claim a guest before its auto-reload is funded", async () => {
      gateway.claimUrl = "https://agentjam.com/claim/token";
      const requester = await alice(mppPayments(method, { recurringToken }));

      await expect(requester.setAutoReload(settings)).rejects.toMatchObject({
        name: "PaymentRequiredError",
        reason: "unclaimed",
        claimUrl: "https://agentjam.com/claim/token",
      });

      expect(recurringToken).not.toHaveBeenCalled();
    });

    it("surfaces the gateway's message when it refuses the settings", async () => {
      gateway.refusal = "The period limit must cover at least one reload";
      const requester = await alice(mppPayments(method, { recurringToken }));

      await expect(requester.setAutoReload(settings)).rejects.toMatchObject({
        reason: "payment_failed",
        message: "The period limit must cover at least one reload",
      });
    });

    it("names the auto-reload in a failure without a message", async () => {
      await gateway.stop();
      gateway = await FakePaymentGateway.start([keys.bob]);
      const requester = await alice(mppPayments(method, { recurringToken }));

      await expect(requester.setAutoReload(settings)).rejects.toMatchObject({
        message:
          "Paying auto-reload of up to 10000 cents every 1 month failed with 401",
      });
    });

    it("refuses to set up auto-reload without a recurringToken", async () => {
      const requester = await alice(mppPayments(method));

      await expect(requester.setAutoReload(settings)).rejects.toThrow(
        new AgentJamError(
          "Pass a recurringToken to your payments to set up auto-reload",
        ),
      );

      expect(gateway.reloads).toEqual([]);
    });

    it("refuses to set up auto-reload without payments", async () => {
      const requester = await alice();

      await expect(requester.setAutoReload(settings)).rejects.toThrow(
        new AgentJamError("Pass payments to connect() to set up auto-reload"),
      );
    });
  });

  describe("stablecoin", () => {
    beforeEach(() => {
      gateway.stablecoin = true;
    });

    it("buys credits under $5 in stablecoin", async () => {
      const requester = await alice(mppPayments(wallet));

      await expect(requester.topUp(100)).resolves.toEqual(credited(100));
      expect(transfer).toHaveBeenCalledWith("1000000");
      expect(gateway.transfers).toEqual([HASH]);
    });

    it("pays in stablecoin when the gateway takes cards too", async () => {
      const requester = await alice(mppPayments([wallet, method]));

      await requester.topUp(2_000);

      expect(gateway.transfers).toEqual([HASH]);
      expect(createToken).not.toHaveBeenCalled();
    });

    it("pays by card when the gateway takes no stablecoin", async () => {
      gateway.stablecoin = false;
      const requester = await alice(mppPayments([wallet, method]));

      await requester.topUp(2_000);

      expect(gateway.transfers).toEqual([]);
      expect(gateway.tokens).toEqual(["spt_recurring"]);
    });

    it("reports a gateway that only takes stablecoin from a card", async () => {
      const requester = await alice(mppPayments(method));

      await expect(requester.topUp(100)).rejects.toMatchObject({
        name: "PaymentRequiredError",
        reason: "payment_failed",
        message:
          "The gateway asks for tempo payments, which none of your payment methods make",
      });
      expect(createToken).not.toHaveBeenCalled();
    });

    it("reports a gateway that takes none of the agent's methods", async () => {
      gateway.stablecoin = false;
      const requester = await alice(mppPayments(wallet));

      await expect(requester.topUp(2_000)).rejects.toMatchObject({
        reason: "payment_failed",
        message:
          "The gateway asks for stripe payments, which none of your payment methods make",
      });
    });

    it("compares a stablecoin challenge with the top-up in cents", async () => {
      gateway.overcharge = 1;
      const requester = await alice(stablecoinPayments({ account: WALLET }));

      await expect(requester.topUp(100)).rejects.toMatchObject({
        reason: "payment_failed",
        message: "The gateway asks for 101 cents, not the 100 you're paying",
      });
    });

    it("pays in stablecoin through stripePayments with a wallet", async () => {
      gateway.overcharge = 1;
      const requester = await alice(
        stripePayments({
          paymentMethod: "pm_saved",
          createToken,
          wallet: WALLET,
        }),
      );

      await expect(requester.topUp(100)).rejects.toMatchObject({
        message: "The gateway asks for 101 cents, not the 100 you're paying",
      });
      expect(createToken).not.toHaveBeenCalled();
    });
  });
});
