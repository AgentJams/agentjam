import { SurfaceSnapshotModel } from "./models.js";
import type { SurfaceSnapshotRecord } from "./types.js";

class Commands {
  public find(scheduleId: string) {
    return SurfaceSnapshotModel.findOne({ scheduleId })
      .lean<SurfaceSnapshotRecord>()
      .exec();
  }

  public async save(record: SurfaceSnapshotRecord) {
    await SurfaceSnapshotModel.updateOne(
      { scheduleId: record.scheduleId },
      { $set: record },
      { upsert: true },
    );
  }
}

export const MonitorCommands = new Commands();
