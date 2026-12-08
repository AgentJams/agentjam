import { Duffel } from "@duffel/api";
import type {
  CreateOfferRequest,
  CreateOrder,
  ListOffersParams,
  Offer,
  Order,
} from "@duffel/api/types";
import { SUPPLIER_TIMEOUT_MS } from "./constants.js";

class Commands {
  private client: Duffel | undefined;

  private get duffel() {
    const token = process.env.DUFFEL_ACCESS_TOKEN;

    if (!token) {
      throw new Error("DUFFEL_ACCESS_TOKEN must be set to reach Duffel");
    }

    this.client ??= new Duffel({ token });

    return this.client;
  }

  public async createOfferRequest(request: CreateOfferRequest) {
    const { data } = await this.duffel.offerRequests.create({
      ...request,
      return_offers: false,
      supplier_timeout: SUPPLIER_TIMEOUT_MS,
    });

    return data.id;
  }

  public async listOffers(params: ListOffersParams): Promise<Offer[]> {
    const { data } = await this.duffel.offers.list(params);

    return data;
  }

  public async getOffer(offerId: string): Promise<Offer> {
    const { data } = await this.duffel.offers.get(offerId);

    return data;
  }

  public async createOrder(order: CreateOrder): Promise<Order> {
    const { data } = await this.duffel.orders.create(order);

    return data;
  }
}

export const FlightCommands = new Commands();
