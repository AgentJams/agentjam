type Entry<T> = {
  response: Promise<T>;
  releasedAt?: number;
};

/**
 * Remembers responses by idempotency key, so a repeated request is answered again instead of
 * being handled twice. Entries last until released, then for `window` milliseconds.
 * Invariant: released entries are ordered by release time, so eviction stops at the first young one.
 */
export class IdempotencyCache<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(private readonly window: number) {}

  /** Returns the remembered response for `key`, or remembers the one `respond` produces. */
  public remember(
    key: string,
    respond: () => Promise<T>,
  ): { response: Promise<T>; repeated: boolean } {
    this.evict();

    const entry = this.entries.get(key);
    if (entry) return { response: entry.response, repeated: true };

    const response = respond();
    this.entries.set(key, { response });
    return { response, repeated: false };
  }

  /** Starts the window after which `key` is forgotten. */
  public release(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;

    this.entries.delete(key);
    this.entries.set(key, { response: entry.response, releasedAt: Date.now() });
  }

  /** Forgets `key` right away, unless it has since been remembered with a different response. */
  public forget(key: string, response: Promise<T>) {
    if (this.entries.get(key)?.response === response) this.entries.delete(key);
  }

  private evict() {
    const cutoff = Date.now() - this.window;

    for (const [key, { releasedAt }] of this.entries) {
      if (releasedAt === undefined) continue;
      if (releasedAt > cutoff) return;
      this.entries.delete(key);
    }
  }
}
