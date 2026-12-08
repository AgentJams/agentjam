import { BulkServices } from "../bulk/services.js";
import type { BulkReadContext } from "../bulk/types.js";
import type { MailSearch } from "../mail/types.js";
import { MAX_SUBSCRIPTIONS_LISTED } from "./constants.js";
import type { SubscriptionReport } from "./types.js";
import { subscriptionsOf } from "./utils.js";

class Services {
  public async list(
    { adapter, signal }: BulkReadContext,
    search: MailSearch,
  ): Promise<SubscriptionReport> {
    const { matches, capped } = await BulkServices.matches(
      adapter,
      search,
      signal,
    );

    const senders = subscriptionsOf(
      await BulkServices.states(adapter, matches, signal),
    );

    return {
      matched: matches.length,
      capped,
      fromLists: senders.reduce((total, { count }) => total + count, 0),
      senderCount: senders.length,
      senders: senders.slice(0, MAX_SUBSCRIPTIONS_LISTED),
    };
  }
}

export const SubscriptionServices = new Services();
