import { Sandbox } from "e2b";
import { PI_PACKAGE } from "../sandbox/constants.js";
import { RepoSnapshotCommands } from "./commands.js";
import { SNAPSHOT_IDLE_TTL_MS } from "./constants.js";

class Services {
  public async claim(
    principal: string,
    repositoryId: number,
    template: string,
  ) {
    const record = await RepoSnapshotCommands.touch(
      principal,
      repositoryId,
      PI_PACKAGE,
    );

    // INVARIANT: a snapshot taken on another build of the sandbox template is never handed out,
    // since it lacks the tools this code expects, so the sandbox boots from the template once and
    // the snapshot it takes replaces the old one.
    return record?.template === template ? record.snapshotId : undefined;
  }

  public async replace(
    principal: string,
    repositoryId: number,
    snapshotId: string,
    template: string,
  ) {
    const previous = await RepoSnapshotCommands.replace(
      principal,
      repositoryId,
      snapshotId,
      PI_PACKAGE,
      template,
    );

    if (previous && previous.snapshotId !== snapshotId) {
      await this.deleteSnapshot(previous.snapshotId);
    }
  }

  public async sweepIdle(now = new Date()) {
    const cutoff = new Date(now.getTime() - SNAPSHOT_IDLE_TTL_MS);
    const idleRecords = await RepoSnapshotCommands.findIdleSince(cutoff);

    for (const { snapshotId } of idleRecords) {
      if (await RepoSnapshotCommands.deleteIfIdleSince(snapshotId, cutoff)) {
        await this.deleteSnapshot(snapshotId);
      }
    }
  }

  public async deleteForPrincipal(principal: string) {
    const records = await RepoSnapshotCommands.findByPrincipal(principal);

    for (const { snapshotId } of records) {
      await RepoSnapshotCommands.deleteBySnapshotId(snapshotId);
      await this.deleteSnapshot(snapshotId);
    }
  }

  private async deleteSnapshot(snapshotId: string) {
    await Sandbox.deleteSnapshot(snapshotId).catch(() => false);
  }
}

export const RepoSnapshotServices = new Services();
