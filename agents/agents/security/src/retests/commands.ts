import { KeptTestModel } from "./models.js";
import type { KeptTestRecord } from "./types.js";

class Commands {
  public async record(test: KeptTestRecord) {
    await KeptTestModel.updateOne(
      { bundleHash: test.bundleHash },
      { $setOnInsert: test },
      { upsert: true },
    );
  }

  public find(bundleHash: string) {
    return KeptTestModel.findOne({ bundleHash }).lean<KeptTestRecord>().exec();
  }
}

export const RetestCommands = new Commands();
