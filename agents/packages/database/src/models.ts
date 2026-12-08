import type { JsonObject } from "@agentjam/sdk";
import { index, modelOptions, prop, Severity } from "@typegoose/typegoose";
import { Schema } from "mongoose";
import { WATERMARK_TTL_SECONDS } from "./constants.js";

@modelOptions({
  schemaOptions: { collection: "watermarks" },
  options: { allowMixed: Severity.ALLOW },
})
@index({ updatedAt: 1 }, { expireAfterSeconds: WATERMARK_TTL_SECONDS })
export class Watermark {
  @prop({ required: true, type: String })
  public _id!: string;

  @prop({ required: true, type: Schema.Types.Mixed })
  public watermark!: JsonObject;

  @prop({ required: true, type: Date })
  public updatedAt!: Date;
}
