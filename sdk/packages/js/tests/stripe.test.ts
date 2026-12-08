import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentJamError, PaymentRequiredError } from "../src/index.js";
import { issueToken } from "../src/stripe.js";

const challenge = {
  amount: "500",
  currency: "usd",
  expiresAt: 1_900_000_000,
  networkId: "profile_seller",
  paymentMethod: "pm_card_visa",
} as Parameters<ReturnType<typeof issueToken>>[0];

const fields = (init: RequestInit | undefined) =>
  Object.fromEntries(init?.body as URLSearchParams);

describe("issueToken", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockResolvedValue(Response.json({ id: "spt_issued" }));
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("grants a test token through Stripe's test helper for a test key", async () => {
    const create = issueToken({
      apiKey: "sk_test_buyer",
      paymentMethod: "pm_saved",
    });

    await expect(create(challenge)).resolves.toBe("spt_issued");

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      "https://api.stripe.com/v1/test_helpers/shared_payment/granted_tokens",
    );
    expect(init?.headers).toEqual({
      authorization: "Bearer sk_test_buyer",
      "stripe-version": "2026-07-29.preview",
    });
    expect(fields(init)).toEqual({
      payment_method: "pm_saved",
      "usage_limits[currency]": "usd",
      "usage_limits[max_amount]": "500",
      "usage_limits[expires_at]": "1900000000",
    });
  });

  it("issues a live token to the seller's profile with the challenge's metadata", async () => {
    const create = issueToken({
      apiKey: "rk_live_buyer",
      paymentMethod: "pm_saved",
    });

    await create({ ...challenge, metadata: { task: "paint" } });

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.stripe.com/v1/shared_payment/issued_tokens");
    expect(fields(init)).toMatchObject({
      "seller_details[network_business_profile]": "profile_seller",
      "metadata[task]": "paint",
    });
  });

  it("reports an API key Stripe rejects as a setup error, not a refused payment", async () => {
    fetch.mockResolvedValue(
      Response.json(
        { error: { message: "Invalid API Key provided: sk_test_***uyer" } },
        { status: 401 },
      ),
    );
    const create = issueToken({
      apiKey: "sk_test_buyer",
      paymentMethod: "pm_saved",
    });

    const issuing = create(challenge);

    await expect(issuing).rejects.toThrow(AgentJamError);
    await expect(issuing).rejects.not.toThrow(PaymentRequiredError);
    await expect(issuing).rejects.toThrow(
      "Stripe rejected your apiKey: Invalid API Key provided: sk_test_***uyer",
    );
  });

  it("reports Stripe's reason when it won't issue a token", async () => {
    fetch.mockResolvedValue(
      Response.json(
        { error: { message: "No such PaymentMethod: 'pm_saved'" } },
        { status: 400 },
      ),
    );
    const create = issueToken({
      apiKey: "sk_test_buyer",
      paymentMethod: "pm_saved",
    });

    const issuing = create(challenge);

    await expect(issuing).rejects.toThrow(PaymentRequiredError);
    await expect(issuing).rejects.toMatchObject({
      reason: "payment_failed",
      message:
        "Stripe couldn't issue a payment token: No such PaymentMethod: 'pm_saved'",
    });
  });
});
