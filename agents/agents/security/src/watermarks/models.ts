import { Watermark } from "@agentjam/lib-database";
import { database } from "../database/models.js";

export const WatermarkModel = database.model(Watermark);
