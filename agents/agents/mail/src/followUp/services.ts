import { mapWithConcurrency } from "@agentjam/lib-utils";
import { BulkServices } from "../bulk/services.js";
import type { BulkReadContext } from "../bulk/types.js";
import type { MailSearch } from "../mail/types.js";
import {
  FOLLOW_UP_CONCURRENCY,
  MAX_FOLLOW_UP_THREADS,
  MAX_UNANSWERED_LISTED,
} from "./constants.js";
import type { UnansweredReport } from "./types.js";
import { unansweredOf } from "./utils.js";

class Services {
  /**
   * Finds the threads among a search's matches that nobody has answered: the ones whose latest email the
   * mailbox's owner sent. It follows every page of matches and reads each thread's summaries, changing nothing.
   *
   * @param context The mailbox to search.
   * @param search The search choosing the emails to check, in the provider's own syntax, which is usually
   * the owner's sent mail over a period.
   * @return How many emails matched, how many threads were checked, and the unanswered ones, longest waiting
   * first.
   */
  public async unanswered(
    { adapter, signal }: BulkReadContext,
    search: MailSearch,
  ): Promise<UnansweredReport> {
    const { matches, capped } = await BulkServices.matches(
      adapter,
      search,
      signal,
    );

    const threadIds = [...new Set(matches.map(({ threadId }) => threadId))];
    const checked = threadIds.slice(0, MAX_FOLLOW_UP_THREADS);
    const { all } = await adapter.getAccountAddresses();
    const now = new Date();

    const threads = await mapWithConcurrency(
      checked,
      FOLLOW_UP_CONCURRENCY,
      async (threadId) => {
        signal.throwIfAborted();

        return adapter.describeThread(threadId);
      },
    );

    const unanswered = threads
      .flatMap((thread) => unansweredOf(thread, all, now) ?? [])
      .toSorted((first, second) => second.waitingDays - first.waitingDays);

    return {
      matched: matches.length,
      threads: checked.length,
      capped: capped || checked.length < threadIds.length,
      unansweredCount: unanswered.length,
      unanswered: unanswered.slice(0, MAX_UNANSWERED_LISTED),
    };
  }
}

export const FollowUpServices = new Services();
