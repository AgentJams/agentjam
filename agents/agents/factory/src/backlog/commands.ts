import { BacklogEntryModel } from "./models.js";
import type { BacklogOutcome, BacklogScope } from "./types.js";

class Commands {
  public async listTriaged({ principal, repository }: BacklogScope) {
    const entries = await BacklogEntryModel.find({ principal, repository })
      .select({ issue: 1 })
      .lean();

    return new Set(entries.map(({ issue }) => issue));
  }

  public async findEarlierByFingerprint(
    { principal, repository }: BacklogScope,
    fingerprint: string,
    before: number,
  ) {
    // INVARIANT: the original of a duplicate is the issue opened first, so only an issue with a
    // lower number is one.
    const entry = await BacklogEntryModel.findOne({
      principal,
      repository,
      fingerprint,
      issue: { $lt: before },
    })
      .sort({ issue: 1 })
      .lean();

    return entry?.issue;
  }

  public async record(
    { principal, repository }: BacklogScope,
    issue: number,
    outcome: BacklogOutcome,
    fingerprint: string | undefined,
  ) {
    await BacklogEntryModel.updateOne(
      { principal, repository, issue },
      {
        $set: {
          outcome,
          ...(fingerprint === undefined ? {} : { fingerprint }),
        },
      },
      { upsert: true },
    );
  }
}

export const BacklogCommands = new Commands();
