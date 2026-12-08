import type { Types } from "mongoose";
import type { Casefile } from "./models.js";

export type CasefileRecord = Casefile & { _id: Types.ObjectId };
