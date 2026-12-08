import type {
  Airport,
  CreateOfferRequest,
  CreateOrderPassenger,
  FlightsCondition,
  Offer,
  Order,
  Place,
} from "@duffel/api/types";
import {
  BOOKING_MARKUP_BPS,
  BPS_SCALE,
  DUFFEL_MANAGED_CONTENT_FEE_BPS,
  DUFFEL_ORDER_FEE_CENTS,
} from "./constants.js";
import type {
  BookingReceipt,
  DuffelApiError,
  FlightSearch,
  IncludedBags,
  ItinerarySegment,
  ItinerarySlice,
  OfferSummary,
  PriceMonitor,
  SegmentSummary,
  SliceSummary,
  Traveller,
} from "./types.js";

export const toCents = (amount: string) => Math.round(Number(amount) * 100);

export const bookingCostCents = (fareCents: number) =>
  fareCents +
  DUFFEL_ORDER_FEE_CENTS +
  Math.ceil((fareCents * DUFFEL_MANAGED_CONTENT_FEE_BPS) / BPS_SCALE);

export const bookingChargeCents = (fareCents: number) =>
  Math.round(
    (bookingCostCents(fareCents) * (BPS_SCALE + BOOKING_MARKUP_BPS)) /
      BPS_SCALE,
  );

export const describeDuffelError = (error: DuffelApiError) =>
  error.errors.map(({ message }) => message).join("; ") || error.message;

const placeCode = (place: Place | Airport) => place.iata_code ?? place.name;

const isAllowed = (condition: FlightsCondition | null) =>
  condition?.allowed ?? null;

const summarizeSegment = (segment: ItinerarySegment): SegmentSummary => ({
  flightNumber: `${segment.marketing_carrier.iata_code ?? ""}${segment.marketing_carrier_flight_number}`,
  airline: segment.marketing_carrier.name,
  operatedBy: segment.operating_carrier.name,
  origin: placeCode(segment.origin),
  destination: placeCode(segment.destination),
  departingAt: segment.departing_at,
  arrivingAt: segment.arriving_at,
  duration: segment.duration,
});

const summarizeSlice = (slice: ItinerarySlice): SliceSummary => ({
  origin: placeCode(slice.origin),
  destination: placeCode(slice.destination),
  duration: slice.duration,
  stops: slice.segments.length - 1,
  fareBrand: slice.fare_brand_name,
  segments: slice.segments.map(summarizeSegment),
});

const includedBags = (offer: Offer): IncludedBags => {
  const baggages = offer.slices[0]?.segments[0]?.passengers[0]?.baggages ?? [];

  const countOf = (type: string) =>
    baggages
      .filter((baggage) => baggage.type === type)
      .reduce((total, baggage) => total + baggage.quantity, 0);

  return { carryOn: countOf("carry_on"), checked: countOf("checked") };
};

export const summarizeOffer = (offer: Offer): OfferSummary => ({
  offerId: offer.id,
  airline: offer.owner.name,
  totalAmount: offer.total_amount,
  currency: offer.total_currency,
  estimatedBookingChargeCents: bookingChargeCents(toCents(offer.total_amount)),
  expiresAt: offer.expires_at,
  slices: offer.slices.map(summarizeSlice),
  includedBags: includedBags(offer),
  refundable: isAllowed(offer.conditions.refund_before_departure),
  changeable: isAllowed(offer.conditions.change_before_departure),
  passengerIdentityDocumentsRequired:
    offer.passenger_identity_documents_required,
});

export const toOfferRequest = (search: FlightSearch): CreateOfferRequest => ({
  slices: search.slices.map(({ origin, destination, departureDate }) => ({
    origin,
    destination,
    departure_date: departureDate,
    arrival_time: null,
    departure_time: null,
  })),
  passengers: search.passengers,
  ...(search.cabinClass && { cabin_class: search.cabinClass }),
  ...(search.maxConnections !== undefined && {
    max_connections: search.maxConnections,
  }),
});

export const toFlightSearch = (monitor: PriceMonitor): FlightSearch => {
  const { origin, destination, departureDate, returnDate } = monitor;

  return {
    slices: [
      { origin, destination, departureDate },
      ...(returnDate
        ? [
            {
              origin: destination,
              destination: origin,
              departureDate: returnDate,
            },
          ]
        : []),
    ],
    passengers: monitor.passengers,
    cabinClass: monitor.cabinClass,
    maxConnections: monitor.maxConnections,
    sort: "price",
    limit: monitor.limit,
  };
};

const passengerIdAt = (offer: Offer, index: number) => {
  const passenger = offer.passengers[index];

  if (!passenger) {
    throw new Error(`Offer ${offer.id} has no passenger at index ${index}`);
  }

  return passenger.id;
};

export const toOrderPassengers = (
  offer: Offer,
  travellers: Traveller[],
): CreateOrderPassenger[] =>
  travellers.map((traveller, index) => ({
    id: passengerIdAt(offer, index),
    title: traveller.title,
    gender: traveller.gender,
    given_name: traveller.givenName,
    family_name: traveller.familyName,
    born_on: traveller.bornOn,
    email: traveller.email,
    phone_number: traveller.phoneNumber,
    ...(traveller.infantIndex !== undefined && {
      infant_passenger_id: passengerIdAt(offer, traveller.infantIndex),
    }),
    ...(traveller.identityDocument && {
      identity_documents: [
        {
          type: traveller.identityDocument.type,
          unique_identifier: traveller.identityDocument.uniqueIdentifier,
          issuing_country_code: traveller.identityDocument.issuingCountryCode,
          expires_on: traveller.identityDocument.expiresOn,
        },
      ],
    }),
  }));

export const toReceipt = (order: Order): BookingReceipt => {
  const carriers = [
    order.owner,
    ...order.slices.flatMap((slice) =>
      slice.segments.map((segment) => segment.marketing_carrier),
    ),
  ];

  return {
    orderId: order.id,
    bookingReference: order.booking_reference,
    airline: order.owner.name,
    liveMode: order.live_mode,
    totalAmount: order.total_amount,
    currency: order.total_currency,
    slices: order.slices.map(summarizeSlice),
    passengers: order.passengers.map(
      ({ given_name, family_name }) => `${given_name} ${family_name}`,
    ),
    conditionsOfCarriageUrls: [
      ...new Set(
        carriers.flatMap(({ conditions_of_carriage_url: url }) =>
          url ? [url] : [],
        ),
      ),
    ],
  };
};
