import type { DuffelError } from "@duffel/api";
import type { OfferSlice, OfferSliceSegment } from "@duffel/api/types";
import type {
  CABIN_CLASSES,
  GENDERS,
  SORT_ORDERS,
  TITLES,
} from "./constants.js";

export type DuffelApiError = InstanceType<typeof DuffelError>;

export type CabinClass = (typeof CABIN_CLASSES)[number];

export type SortOrder = (typeof SORT_ORDERS)[number];

export type Title = (typeof TITLES)[number];

export type Gender = (typeof GENDERS)[number];

export type SearchSlice = {
  origin: string;
  destination: string;
  departureDate: string;
};

export type SearchPassenger = { type: "adult" } | { age: number };

export type FlightSearch = {
  slices: SearchSlice[];
  passengers: SearchPassenger[];
  cabinClass?: CabinClass | undefined;
  maxConnections?: 0 | 1 | 2 | undefined;
  sort: SortOrder;
  limit: number;
};

export type ItinerarySegment = Pick<
  OfferSliceSegment,
  | "origin"
  | "destination"
  | "departing_at"
  | "arriving_at"
  | "duration"
  | "marketing_carrier"
  | "marketing_carrier_flight_number"
  | "operating_carrier"
>;

export type ItinerarySlice = Pick<
  OfferSlice,
  "origin" | "destination" | "duration" | "fare_brand_name"
> & {
  segments: ItinerarySegment[];
};

export type SegmentSummary = {
  flightNumber: string;
  airline: string;
  operatedBy: string;
  origin: string;
  destination: string;
  departingAt: string;
  arrivingAt: string;
  duration: string | null;
};

export type SliceSummary = {
  origin: string;
  destination: string;
  duration: string | null;
  stops: number;
  fareBrand: string | null;
  segments: SegmentSummary[];
};

export type IncludedBags = {
  carryOn: number;
  checked: number;
};

export type OfferSummary = {
  offerId: string;
  airline: string;
  totalAmount: string;
  currency: string;
  estimatedBookingChargeCents: number;
  expiresAt: string;
  slices: SliceSummary[];
  includedBags: IncludedBags;
  refundable: boolean | null;
  changeable: boolean | null;
  passengerIdentityDocumentsRequired: boolean;
};

export type SearchResults = {
  offerRequestId: string;
  offers: OfferSummary[];
};

export type PriceMonitor = {
  origin: string;
  destination: string;
  departureDate: string;
  returnDate?: string | undefined;
  passengers: SearchPassenger[];
  cabinClass?: CabinClass | undefined;
  maxConnections?: 0 | 1 | 2 | undefined;
  targetTotalAmount?: string | undefined;
  limit: number;
};

export type PriceCheck = {
  checkedAt: string;
  lowestTotalAmount: string | null;
  currency: string | null;
  targetReached?: boolean;
  offers: OfferSummary[];
};

export type IdentityDocument = {
  type: "passport";
  uniqueIdentifier: string;
  issuingCountryCode: string;
  expiresOn: string;
};

export type Traveller = {
  title: Title;
  givenName: string;
  familyName: string;
  gender: Gender;
  bornOn: string;
  email: string;
  phoneNumber: string;
  identityDocument?: IdentityDocument | undefined;
  infantIndex?: number | undefined;
};

export type BookingRequest = {
  offerId: string;
  expectedTotalAmount: string;
  passengers: Traveller[];
};

export type BookingReceipt = {
  orderId: string;
  bookingReference: string;
  airline: string;
  liveMode: boolean;
  totalAmount: string;
  currency: string;
  slices: SliceSummary[];
  passengers: string[];
  conditionsOfCarriageUrls: string[];
};

export type OrderMetadata = Record<string, string>;
