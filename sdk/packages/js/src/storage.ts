import { setTimeout as sleep } from "node:timers/promises";
import { type BackoffTiming, computeBackoff } from "./backoff.js";
import { AgentJamError } from "./errors.js";

export const defaultRetry: BackoffTiming = {
  initialDelay: 500,
  maxDelay: 30_000,
};

export const maxFailures = 5;

const retriedStatuses = new Set([408, 429]);

/** A storage request answered with an error status, which retries may or may not cure. */
export class StorageRefusal extends Error {
  constructor(public readonly status: number) {
    super(`storage answered with ${status}`);
  }
}

/**
 * Checks whether a failed storage request is worth retrying: a dropped connection or a status storage
 * answers while busy or failing, but none of the SDK's own errors.
 *
 * @param error What the request failed with.
 * @returns Whether to retry it.
 */
export const isRetryable = (error: unknown) =>
  error instanceof StorageRefusal
    ? error.status >= 500 || retriedStatuses.has(error.status)
    : !(error instanceof AgentJamError);

/**
 * Runs a storage request until it succeeds, retrying failures `isWorthRetry` accepts with jittered backoff
 * until five fail in a row.
 *
 * @param request Sends the request, afresh on every attempt.
 * @param options Which failures to retry, how long to wait between attempts, and a signal that stops retrying.
 * @returns What the request resolved with.
 * @throws What the last attempt failed with.
 */
export const retryStorage = async <T>(
  request: () => Promise<T>,
  {
    isWorthRetry = isRetryable,
    retry = defaultRetry,
    signal,
  }: {
    isWorthRetry?: (error: unknown) => boolean;
    retry?: BackoffTiming | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<T> => {
  for (let failures = 0; ; failures++) {
    try {
      return await request();
    } catch (error) {
      signal?.throwIfAborted();
      if (!isWorthRetry(error) || failures >= maxFailures) throw error;

      await sleep(computeBackoff(failures, retry), undefined, { signal });
    }
  }
};
