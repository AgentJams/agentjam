import type { JsonObject, WatermarkStore } from "@agentjam/sdk";
import type { Watermark } from "./models.js";
import type { Model } from "./types.js";

/**
 * Backs the SDK's `WatermarkStore` with MongoDB, so polled events resume where they left off. Watermarks expire 30
 * days after their last write.
 */
export class MongoWatermarkStore implements WatermarkStore {
  constructor(private readonly model: Model<typeof Watermark>) {}

  public async get(key: string) {
    const stored = await this.model.findById(key).lean();

    return stored?.watermark;
  }

  public async set(key: string, watermark: JsonObject) {
    await this.model.updateOne(
      { _id: key },
      { $set: { watermark, updatedAt: new Date() } },
      { upsert: true },
    );
  }
}
