import { DigestModel } from "./models.js";
import type { DigestScope, StoredGroup } from "./types.js";

class Commands {
  public find({ principal, repository }: DigestScope) {
    return DigestModel.findOne({ principal, repository }).lean();
  }

  public async save(
    { principal, repository }: DigestScope,
    digestedAt: Date,
    groups: StoredGroup[],
  ) {
    await DigestModel.updateOne(
      { principal, repository },
      { $set: { digestedAt, groups } },
      { upsert: true },
    );
  }
}

export const DigestCommands = new Commands();
