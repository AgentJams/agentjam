import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdempotencyCache } from "../src/idempotency.js";

const window = 1000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("IdempotencyCache", () => {
  it("answers a repeated key with the first response", async () => {
    const cache = new IdempotencyCache<string>(window);
    const respond = vi.fn<() => Promise<string>>(async () => "first");

    const first = cache.remember("key", respond);
    const second = cache.remember("key", respond);

    expect(first.repeated).toBe(false);
    expect(second.repeated).toBe(true);
    expect(await second.response).toBe("first");
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("keeps unreleased responses however old they get", () => {
    const cache = new IdempotencyCache<string>(window);

    cache.remember("running", async () => "task");
    vi.advanceTimersByTime(window * 10);

    expect(cache.remember("running", async () => "again").repeated).toBe(true);
  });

  it("forgets released responses once the window passes", () => {
    const cache = new IdempotencyCache<string>(window);

    cache.remember("old", async () => "old");
    cache.release("old");
    vi.advanceTimersByTime(window / 2);
    cache.remember("young", async () => "young");
    cache.release("young");
    vi.advanceTimersByTime(window / 2);

    expect(cache.remember("young", async () => "again").repeated).toBe(true);
    expect(cache.remember("old", async () => "again").repeated).toBe(false);
  });

  it("forgets a key only while it still holds the given response", async () => {
    const cache = new IdempotencyCache<string>(window);
    const { response: stale } = cache.remember("key", async () => "stale");

    cache.forget("key", stale);
    const { response: fresh } = cache.remember("key", async () => "fresh");
    cache.forget("key", stale);

    expect(await cache.remember("key", async () => "again").response).toBe(
      await fresh,
    );
  });
});
