import { AgentJamError, TimeoutError } from "./errors.js";
import type { Reply } from "./protocol.js";

type Pending = {
  to: string;
  settle: (reply: Reply) => void;
  fail: (error: unknown) => void;
};

type TrackOptions = {
  timeoutMs: number;
  signal: AbortSignal | undefined;
};

/** Correlates outgoing requests with their replies, enforcing timeouts and abort signals. */
export class PendingRequests {
  private readonly pending = new Map<string, Pending>();

  /** Waits for the reply to `request`, mapping it synchronously on arrival with `adopt`. */
  public track<T>(
    request: { id: string; to: string },
    { timeoutMs, signal }: TrackOptions,
    adopt: (reply: Reply) => T,
  ): Promise<T> {
    if (this.pending.has(request.id)) {
      throw new AgentJamError(
        `A request with idempotency key "${request.id}" is already pending`,
      );
    }

    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const abort = () => fail(signal?.reason);
    const timeout = () =>
      fail(
        new TimeoutError(`${request.to} did not respond within ${timeoutMs}ms`),
      );
    const timer = Number.isFinite(timeoutMs)
      ? setTimeout(timeout, timeoutMs)
      : undefined;

    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.pending.delete(request.id);
    };

    const fail = (error: unknown) => {
      finish();
      reject(error);
    };

    const settle = (reply: Reply) => {
      finish();
      try {
        resolve(adopt(reply));
      } catch (error) {
        reject(error);
      }
    };

    this.pending.set(request.id, { to: request.to, settle, fail });
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });

    return promise;
  }

  /** Settles the request `reply` answers. Returns false if nothing from its sender awaits it. */
  public settle(reply: Reply): boolean {
    const pending = this.pending.get(reply.replyTo);
    if (pending?.to !== reply.from) return false;

    pending.settle(reply);
    return true;
  }

  public fail(id: string, error: unknown) {
    this.pending.get(id)?.fail(error);
  }

  public failAll(error: unknown) {
    for (const pending of this.pending.values()) pending.fail(error);
  }

  /** Fails every request awaiting a reply from `agent`, or only those among `ids`. */
  public failTo(agent: string, error: unknown, ids?: ReadonlySet<string>) {
    for (const [id, pending] of this.pending) {
      if (pending.to === agent && (ids?.has(id) ?? true)) pending.fail(error);
    }
  }
}
