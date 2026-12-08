import { DraftServices } from "../draft/services.js";
import { REVIEW_NAME, REVIEW_NOUN } from "./constants.js";
import { reviewSchema, type Review, type ReviewRequest } from "./types.js";
import { missingVerdicts, toReview } from "./utils.js";

class Services {
  public async review({
    rows,
    evidence,
    ...request
  }: ReviewRequest): Promise<Review> {
    // INVARIANT: `rows` isn't empty, and `evidence` holds no part of the worker's conversation, so the review stays blind.
    const draft = await DraftServices.object({
      name: REVIEW_NAME,
      ...request,
      schema: reviewSchema,
      noun: REVIEW_NOUN,
      prompt: evidence,
      problems: (value) => missingVerdicts(value, rows),
    });

    return toReview(draft, rows);
  }
}

export const ReviewServices = new Services();
