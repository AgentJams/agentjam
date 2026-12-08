import { modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";

/**
 * A finished test whose findings were kept for a retest: who asked for it, the website it was
 * authorized to test, and the hash of the bundle it delivered.
 */
@modelOptions({
  schemaOptions: { collection: "keptTests", timestamps: true },
})
export class KeptTest {
  @prop({ required: true, unique: true, type: String })
  public bundleHash!: string;

  @prop({ required: true, type: String })
  public requester!: string;

  @prop({ required: true, type: String })
  public taskId!: string;

  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public origin!: string;

  @prop({ required: true, type: Number })
  public accounts!: number;
}

export const KeptTestModel = database.model(KeptTest);
