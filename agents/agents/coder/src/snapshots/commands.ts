import { RepoSnapshotModel } from "./models.js";

class Commands {
  public touch(principal: string, repositoryId: number, piPackage: string) {
    return RepoSnapshotModel.findOneAndUpdate(
      { principal, repositoryId, piPackage },
      { $set: { lastUsedAt: new Date() } },
      { returnDocument: "after" },
    );
  }

  public replace(
    principal: string,
    repositoryId: number,
    snapshotId: string,
    piPackage: string,
    template: string,
  ) {
    return RepoSnapshotModel.findOneAndUpdate(
      { principal, repositoryId },
      { $set: { snapshotId, piPackage, template, lastUsedAt: new Date() } },
      { upsert: true, returnDocument: "before" },
    );
  }

  public findIdleSince(cutoff: Date) {
    return RepoSnapshotModel.find({ lastUsedAt: { $lt: cutoff } });
  }

  public findByPrincipal(principal: string) {
    return RepoSnapshotModel.find({ principal });
  }

  public deleteIfIdleSince(snapshotId: string, cutoff: Date) {
    return RepoSnapshotModel.findOneAndDelete({
      snapshotId,
      lastUsedAt: { $lt: cutoff },
    });
  }

  public deleteBySnapshotId(snapshotId: string) {
    return RepoSnapshotModel.findOneAndDelete({ snapshotId });
  }
}

export const RepoSnapshotCommands = new Commands();
