import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";

@modelOptions({ schemaOptions: { collection: "repoSnapshots" } })
@index({ principal: 1, repositoryId: 1 }, { unique: true })
@index({ lastUsedAt: 1 })
export class RepoSnapshot {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: Number })
  public repositoryId!: number;

  @prop({ required: true, type: String })
  public snapshotId!: string;

  @prop({ type: String })
  public piPackage?: string;

  @prop({ type: String })
  public template?: string;

  @prop({ required: true, type: Date })
  public lastUsedAt!: Date;
}

export const RepoSnapshotModel = database.model(RepoSnapshot);
