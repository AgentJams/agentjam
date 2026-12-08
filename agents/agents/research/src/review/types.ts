import type { Review } from "@agentjam/lib-harness";

/** One blind review of a report, kept so a finish that changed nothing isn't reviewed, and paid for, again. */
export interface ReviewRound {
  // INVARIANT: the fingerprint covers the report as its reader gets it and every row's text.
  fingerprint: string;
  review: Review;
}
