import { TriggerFiringModel } from "./models.js";
import type { Firing, FiringKey } from "./types.js";

class Commands {
  public record(firing: Firing) {
    return TriggerFiringModel.create({ ...firing, firedAt: new Date() });
  }

  public countSince(
    { trigger, principal, repositoryId }: FiringKey,
    since: Date,
  ) {
    return TriggerFiringModel.countDocuments({
      trigger,
      principal,
      repositoryId,
      firedAt: { $gte: since },
    });
  }

  public findLatest({ trigger, principal, repositoryId, subject }: Firing) {
    return TriggerFiringModel.findOne({
      trigger,
      principal,
      repositoryId,
      subject,
    }).sort({ firedAt: -1 });
  }
}

export const TriggerFiringCommands = new Commands();
