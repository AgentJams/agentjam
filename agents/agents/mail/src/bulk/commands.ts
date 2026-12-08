import { mailChangeSchema, type MailReversal } from "../mail/types.js";
import { BULK_RECENT_PLANS } from "./constants.js";
import { BulkPlanModel } from "./models.js";
import type {
  BulkCounts,
  BulkOwner,
  BulkPlanRecord,
  BulkPlanStatus,
  NewBulkPlan,
} from "./types.js";

const ownedBy = ({ principal, provider, emailAddress }: BulkOwner) => ({
  principal,
  provider,
  emailAddress,
});

const toRecord = (stored: BulkPlanRecord): BulkPlanRecord => ({
  ...stored,
  change: mailChangeSchema.parse(stored.change),
});

/** Stores bulk plans, each with the messages its dry run matched and the undo log of its change. */
class Commands {
  public async create(plan: NewBulkPlan) {
    await BulkPlanModel.create(plan);
  }

  public async find(owner: BulkOwner, planId: string) {
    const stored = await BulkPlanModel.findOne({
      ...ownedBy(owner),
      planId,
    }).lean<BulkPlanRecord>();

    return stored === null ? undefined : toRecord(stored);
  }

  public async claim(
    owner: BulkOwner,
    planId: string,
    from: BulkPlanStatus[],
    to: BulkPlanStatus,
  ) {
    // INVARIANT: the plan moves in a single conditional update, so of two calls that start the same plan at
    // once, only one does.
    const stored = await BulkPlanModel.findOneAndUpdate(
      { ...ownedBy(owner), planId, status: { $in: from } },
      { $set: { status: to } },
      { returnDocument: "after" },
    ).lean<BulkPlanRecord>();

    return stored === null ? undefined : toRecord(stored);
  }

  public async logReversals(planId: string, reversals: MailReversal[]) {
    if (reversals.length === 0) {
      return;
    }

    await BulkPlanModel.updateOne(
      { planId },
      { $push: { reversals: { $each: reversals } } },
    );
  }

  public async finishApply(planId: string, counts: BulkCounts) {
    await BulkPlanModel.updateOne(
      { planId },
      { $set: { status: "applied", counts, appliedAt: new Date() } },
    );
  }

  public async finishUndo(planId: string) {
    await BulkPlanModel.updateOne(
      { planId },
      { $set: { status: "undone", undoneAt: new Date() } },
    );
  }

  public async recent(owner: BulkOwner) {
    const stored = await BulkPlanModel.find(ownedBy(owner))
      .sort({ previewedAt: -1 })
      .limit(BULK_RECENT_PLANS)
      .select({ reversals: 0 })
      .lean<BulkPlanRecord[]>();

    return stored.map(toRecord);
  }
}

export const BulkCommands = new Commands();
