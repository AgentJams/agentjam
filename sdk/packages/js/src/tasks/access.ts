import type { ConnectionHolder } from "../connections.js";
import type { Awaitable } from "../types.js";

/** Options for a task's `requireAccess()`. */
export type AccessOptions = {
  /** What the human must do, shown to them beside the link, such as "Give the app access to acme/api". */
  reason: string;
  /** Checks whether the task has the access it needs yet, such as by fetching the repository it lacked. */
  verify: () => Awaitable<boolean>;
  /** Where the human grants the access. Defaults to the connection's own page for it, or else a fresh consent link. */
  url?: string;
};

/** A task waiting on access to `provider` through its holder's connection, which is its schedule's for a run. */
export type AccessWait = {
  provider: string;
  holder: ConnectionHolder;
  proposalId: string;
};

const firstAccessCheckMs = 5_000;

const maxAccessCheckMs = 60_000;

const computeNextCheck = (delayMs: number) =>
  Math.min(delayMs * 2, maxAccessCheckMs);

const waitKey = (provider: string, { requester, id }: ConnectionHolder) =>
  JSON.stringify([provider, requester, id]);

/** One task's wait on access, woken early once its holder's connection is ready, even between its checks. */
class AccessWaiter {
  private woken = false;
  private resume: (() => void) | undefined;

  public constructor(
    public readonly proposalId: string,
    public readonly close: () => void,
  ) {}

  public wake() {
    if (this.resume) return this.resume();

    this.woken = true;
  }

  /**
   * Waits `delayMs`, or less once `wake()` is called, returning at once when it was called since the last wait.
   *
   * @returns Whether a ready connection woke the wait.
   * @throws The reason `signal` aborted with, as soon as it does.
   */
  public async sleep(delayMs: number, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();

    if (this.woken) {
      this.woken = false;

      return true;
    }

    return new Promise<boolean>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.resume = undefined;
      };

      const abort = () => {
        stop();
        reject(signal.reason);
      };

      const timer = setTimeout(() => {
        stop();
        resolve(false);
      }, delayMs);

      this.resume = () => {
        stop();
        resolve(true);
      };

      signal.addEventListener("abort", abort, { once: true });
    });
  }
}

/** Tracks the tasks waiting on access, so a provider's connection becoming ready or relinked reaches each of them. */
export class AccessWaits {
  private readonly waiters = new Map<string, Set<AccessWaiter>>();

  /**
   * Calls `check` after each wait, backing off from 5 seconds to a minute apart, or sooner once the wait's
   * connection is ready, until it returns true.
   *
   * @param check Reports whether the task has its access, told whether a ready connection woke it.
   * @throws The reason `signal` aborted with, as soon as it does.
   */
  public async poll(
    wait: AccessWait,
    signal: AbortSignal,
    check: (woken: boolean) => Promise<boolean>,
  ) {
    const waiter = this.open(wait);

    try {
      for (let delay = firstAccessCheckMs; ; delay = computeNextCheck(delay)) {
        if (await check(await waiter.sleep(delay, signal))) return;
      }
    } finally {
      waiter.close();
    }
  }

  private open({ provider, holder, proposalId }: AccessWait) {
    const key = waitKey(provider, holder);
    const waiters = this.waiters.get(key) ?? new Set<AccessWaiter>();

    const waiter = new AccessWaiter(proposalId, () => {
      waiters.delete(waiter);
      if (waiters.size === 0) this.waiters.delete(key);
    });

    waiters.add(waiter);
    this.waiters.set(key, waiters);

    return waiter;
  }

  public wake(provider: string, holder: ConnectionHolder) {
    for (const waiter of this.findWaiters(provider, holder)) waiter.wake();
  }

  /** The ids of the tasks waiting on access to `provider` through `holder`'s connection. */
  public listWaiting(provider: string, holder: ConnectionHolder) {
    const ids = this.findWaiters(provider, holder).map(
      ({ proposalId }) => proposalId,
    );

    return [...new Set(ids)];
  }

  private findWaiters(provider: string, holder: ConnectionHolder) {
    return [...(this.waiters.get(waitKey(provider, holder)) ?? [])];
  }
}
