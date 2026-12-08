import type { JsonObject } from "./types.js";

/**
 * Where polling triggers keep each schedule's progress, such as the last event they fired, so a session that takes a
 * schedule over, or a restarted one, resumes where the last left off. Back it with your database in production.
 */
export interface WatermarkStore {
  /**
   * Reads a schedule's watermark.
   *
   * @param key Identifies the schedule, as `<requester>/<schedule id>`.
   * @returns The watermark last set for the schedule, or undefined before the first.
   */
  get(key: string): Promise<JsonObject | undefined>;
  /**
   * Replaces a schedule's watermark.
   *
   * @param key Identifies the schedule, as `<requester>/<schedule id>`.
   * @param watermark The schedule's progress, a JSON object of a few hundred bytes.
   * @returns Resolves once the watermark is stored.
   */
  set(key: string, watermark: JsonObject): Promise<void>;
}

/** A `WatermarkStore` in this process's memory, for tests. Its watermarks are lost when the process exits. */
export class MemoryWatermarkStore implements WatermarkStore {
  private readonly watermarks = new Map<string, JsonObject>();

  public async get(key: string) {
    return this.watermarks.get(key);
  }

  public async set(key: string, watermark: JsonObject) {
    this.watermarks.set(key, structuredClone(watermark));
  }
}
