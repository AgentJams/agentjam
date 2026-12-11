import type { Price } from "@agentjam/sdk";

export const CABIN_CLASSES = [
  "economy",
  "premium_economy",
  "business",
  "first",
] as const;

export const SORT_ORDERS = ["price", "duration"] as const;

export const SORT_KEYS = {
  price: "total_amount",
  duration: "total_duration",
} as const;

export const TITLES = ["mr", "ms", "mrs", "miss", "dr"] as const;
export const GENDERS = ["m", "f"] as const;

export const MAX_SLICES = 4;
export const MAX_PASSENGERS = 9;
export const ADULT_AGE = 18;
export const DEFAULT_OFFER_LIMIT = 10;
export const MAX_OFFER_LIMIT = 20;
export const DEFAULT_MONITOR_OFFER_LIMIT = 3;

export const SUPPLIER_TIMEOUT_MS = 20_000;
export const BILLING_CURRENCY = "USD";
export const INFANT_TYPE = "infant_without_seat";

// WARNING: live offers book real tickets paid from the operator's Duffel balance. A booking commits its cost before ordering, which the relay refuses unless the requester funds it, so this only stays off until live bookings are approved.
export const ALLOW_LIVE_BOOKINGS = false;

export const BPS_SCALE = 10_000;
export const DUFFEL_ORDER_FEE_CENTS = 300;
export const DUFFEL_MANAGED_CONTENT_FEE_BPS = 100;

export const BOOKING_PRICE: Price = {
  model: "metered",
  currency: "usd",
  holdCents: 10_000,
  rates: [
    { item: "Airline fare", unit: "fare dollar", cents: 100 },
    {
      item: "Duffel managed content fee",
      unit: "fare dollar",
      cents: (100 * DUFFEL_MANAGED_CONTENT_FEE_BPS) / BPS_SCALE,
    },
    {
      item: "Duffel order fee",
      unit: "booking",
      cents: DUFFEL_ORDER_FEE_CENTS,
    },
  ],
  typicalCents: { low: 15_000, high: 100_000 },
  note:
    "The fare and Duffel's fees at cost, with no markup, committed before the ticket is ordered. " +
    "Search first, and cap the task at the offer's estimatedBookingChargeCents.",
};
