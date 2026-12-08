import type { stripe } from "mppx/client";
import { AgentJamError, PaymentRequiredError } from "./errors.js";

/** Creates a Stripe shared payment token for one task's payment, and resolves with its id. */
export type CreateToken = Parameters<typeof stripe.charge>[0]["createToken"];

type TokenRequest = Parameters<CreateToken>[0];

type Issuer = { apiKey: string | undefined; paymentMethod: string };

type Issued = { id: string; error?: never } | { error: { message: string } };

const API_URL = "https://api.stripe.com/v1/";
const PREVIEW_VERSION = "2026-07-29.preview";
const SECRET_KEY = /^[rs]k_(test|live)_\w+$/;
const UNAUTHORIZED = 401;

const isTestKey = (apiKey: string) => /^[rs]k_test_/.test(apiKey);

const secretKeyOf = (apiKey: string | undefined) => {
  if (!apiKey) {
    throw new AgentJamError(
      "Your Stripe apiKey is empty, which usually means its env var isn't set",
    );
  }

  if (!SECRET_KEY.test(apiKey)) {
    throw new AgentJamError(
      "Your Stripe apiKey must be a secret or restricted key, starting with sk_ or rk_",
    );
  }

  return apiKey;
};

const refusalOf = (status: number, message: string) =>
  status === UNAUTHORIZED
    ? new AgentJamError(`Stripe rejected your apiKey: ${message}`)
    : new PaymentRequiredError(
        "payment_failed",
        `Stripe couldn't issue a payment token: ${message}`,
      );

const sellerFields = ({ networkId, metadata = {} }: TokenRequest) => ({
  ...(networkId && { "seller_details[network_business_profile]": networkId }),
  ...Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => [`metadata[${key}]`, value]),
  ),
});

// WARNING: Stripe's test helper rejects seller details, so test tokens only carry their usage limits.
const endpointFor = (apiKey: string, request: TokenRequest) =>
  isTestKey(apiKey)
    ? { path: "test_helpers/shared_payment/granted_tokens", fields: {} }
    : { path: "shared_payment/issued_tokens", fields: sellerFields(request) };

export const issueToken = ({ apiKey, paymentMethod }: Issuer): CreateToken => {
  const secretKey = secretKeyOf(apiKey);

  return async (request) => {
    const { path, fields } = endpointFor(secretKey, request);
    const response = await fetch(`${API_URL}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secretKey}`,
        "stripe-version": PREVIEW_VERSION,
      },
      body: new URLSearchParams({
        payment_method: paymentMethod,
        "usage_limits[currency]": request.currency,
        "usage_limits[max_amount]": request.amount,
        "usage_limits[expires_at]": String(request.expiresAt),
        ...fields,
      }),
    });

    const issued = (await response.json()) as Issued;
    if (issued.error) throw refusalOf(response.status, issued.error.message);

    return issued.id;
  };
};
