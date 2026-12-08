import { AgentDeclinedError } from "@agentjam/sdk";
import { DuffelError } from "@duffel/api";
import type { Offer } from "@duffel/api/types";
import { FlightCommands } from "./commands.js";
import {
  ALLOW_LIVE_BOOKINGS,
  BILLING_CURRENCY,
  INFANT_TYPE,
  SORT_KEYS,
} from "./constants.js";
import type {
  BookingReceipt,
  BookingRequest,
  FlightSearch,
  OrderMetadata,
  PriceCheck,
  PriceMonitor,
  SearchResults,
  Traveller,
} from "./types.js";
import {
  describeDuffelError,
  summarizeOffer,
  toCents,
  toFlightSearch,
  toOfferRequest,
  toOrderPassengers,
  toReceipt,
} from "./utils.js";

class Services {
  public async searchFlights(search: FlightSearch): Promise<SearchResults> {
    const offerRequestId = await FlightCommands.createOfferRequest(
      toOfferRequest(search),
    );

    const offers = await FlightCommands.listOffers({
      offer_request_id: offerRequestId,
      sort: SORT_KEYS[search.sort],
      limit: search.limit,
    });

    return { offerRequestId, offers: offers.map(summarizeOffer) };
  }

  public assertMonitorable(monitor: PriceMonitor, endsAt: Date | undefined) {
    const departsOn = new Date(monitor.departureDate);

    if (departsOn <= new Date()) {
      throw new AgentDeclinedError(
        `Can't monitor a flight departing on ${monitor.departureDate}. Choose a departure date after today`,
      );
    }

    if (!endsAt || endsAt > departsOn) {
      throw new AgentDeclinedError(
        "A price monitor must end before its flight departs. Schedule it with an expiresAt " +
          `no later than ${departsOn.toISOString()}`,
      );
    }
  }

  public async checkPrices(monitor: PriceMonitor): Promise<PriceCheck> {
    const { offers } = await this.searchFlights(toFlightSearch(monitor));
    const [cheapest] = offers;

    return {
      checkedAt: new Date().toISOString(),
      lowestTotalAmount: cheapest?.totalAmount ?? null,
      currency: cheapest?.currency ?? null,
      ...(monitor.targetTotalAmount && {
        targetReached:
          cheapest?.currency === BILLING_CURRENCY &&
          toCents(cheapest.totalAmount) <= toCents(monitor.targetTotalAmount),
      }),
      offers,
    };
  }

  /**
   * Fetches the latest version of an offer and checks that it can be booked as requested.
   *
   * Precondition: the request passed the book-flight input schema.
   *
   * Postcondition: the returned offer is unexpired, priced in the billing currency at no more than
   * the expected total, and has one passenger per traveller, with every infant assigned to one adult.
   *
   * @param request The offer to book, the total the requester expects to pay, and the travellers.
   * @return The latest version of the offer.
   * @throws {AgentDeclinedError} If the offer can't be found or booked as requested.
   */
  public async assertBookable(request: BookingRequest): Promise<Offer> {
    const offer = await this.fetchOffer(request.offerId);

    if (offer.live_mode && !ALLOW_LIVE_BOOKINGS) {
      throw new AgentDeclinedError(
        "This agent only books Duffel test mode offers for now",
      );
    }

    if (new Date(offer.expires_at) <= new Date()) {
      throw new AgentDeclinedError(
        `Offer ${offer.id} expired at ${offer.expires_at}. Search again for a fresh offer`,
      );
    }

    if (offer.total_currency !== BILLING_CURRENCY) {
      throw new AgentDeclinedError(
        `Offer ${offer.id} is priced in ${offer.total_currency}, but this agent only books offers priced in ${BILLING_CURRENCY}`,
      );
    }

    if (toCents(offer.total_amount) > toCents(request.expectedTotalAmount)) {
      throw new AgentDeclinedError(
        `The price of offer ${offer.id} rose to ${offer.total_amount} ${offer.total_currency} from the ` +
          `${request.expectedTotalAmount} you expected. Propose again with that expectedTotalAmount to accept it`,
      );
    }

    if (offer.passengers.length !== request.passengers.length) {
      throw new AgentDeclinedError(
        `Offer ${offer.id} is for ${offer.passengers.length} passengers, but ${request.passengers.length} were given`,
      );
    }

    if (
      offer.passenger_identity_documents_required &&
      request.passengers.some((traveller) => !traveller.identityDocument)
    ) {
      throw new AgentDeclinedError(
        `${offer.owner.name} requires a passport for every passenger on offer ${offer.id}`,
      );
    }

    this.assertInfantsAssigned(offer, request.passengers);

    return offer;
  }

  public async bookOffer(
    offer: Offer,
    request: BookingRequest,
    metadata: OrderMetadata,
  ): Promise<BookingReceipt> {
    const order = await FlightCommands.createOrder({
      type: "instant",
      selected_offers: [offer.id],
      payments: [
        {
          type: "balance",
          amount: offer.total_amount,
          currency: offer.total_currency,
        },
      ],
      passengers: toOrderPassengers(offer, request.passengers),
      metadata,
    });

    return toReceipt(order);
  }

  private async fetchOffer(offerId: string) {
    try {
      return await FlightCommands.getOffer(offerId);
    } catch (error) {
      if (error instanceof DuffelError) {
        throw new AgentDeclinedError(
          `Couldn't fetch offer ${offerId}: ${describeDuffelError(error)}. Search again for a fresh offer`,
        );
      }

      throw error;
    }
  }

  private assertInfantsAssigned(offer: Offer, travellers: Traveller[]) {
    const infantIndexes = offer.passengers.flatMap((passenger, index) =>
      passenger.type === INFANT_TYPE ? [index] : [],
    );

    const assignedIndexes = travellers.flatMap((traveller) =>
      traveller.infantIndex === undefined ? [] : [traveller.infantIndex],
    );

    const eachInfantHasOneAdult =
      assignedIndexes.length === infantIndexes.length &&
      new Set(assignedIndexes).size === assignedIndexes.length &&
      infantIndexes.every((index) => assignedIndexes.includes(index));

    if (!eachInfantHasOneAdult) {
      throw new AgentDeclinedError(
        `Each infant on offer ${offer.id} (passenger indexes: ${infantIndexes.join(", ") || "none"}) ` +
          "needs exactly one adult whose infantIndex names it",
      );
    }
  }
}

export const FlightServices = new Services();
