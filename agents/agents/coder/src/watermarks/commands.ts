import { MongoWatermarkStore } from "@agentjam/lib-database";
import { WatermarkModel } from "./models.js";

export const WatermarkCommands = new MongoWatermarkStore(WatermarkModel);
