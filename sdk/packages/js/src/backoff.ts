/** How long retries wait: `initialDelay` milliseconds before the second attempt, doubling up to `maxDelay`. */
export type BackoffTiming = { initialDelay: number; maxDelay: number };

/**
 * Computes how long to wait before retrying, jittered to between half and all of the doubled delay so
 * clients that failed together don't retry together.
 *
 * @param attempt How many retries came before this one, from 0.
 * @param timing The first and largest delays, in milliseconds.
 * @returns The delay in milliseconds.
 */
export const computeBackoff = (
  attempt: number,
  { initialDelay, maxDelay }: BackoffTiming,
) =>
  Math.min(maxDelay, initialDelay * 2 ** attempt) * (0.5 + Math.random() / 2);
