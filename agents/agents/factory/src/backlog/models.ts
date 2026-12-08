import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import { BACKLOG_OUTCOMES } from "./constants.js";
import type { BacklogOutcome } from "./types.js";

// INVARIANT: an issue is triaged once per principal, so a later run neither comments on it again
// nor starts a second coder task for it.
@modelOptions({
  schemaOptions: { collection: "backlog_entries", timestamps: true },
})
@index({ principal: 1, repository: 1, issue: 1 }, { unique: true })
@index({ principal: 1, repository: 1, fingerprint: 1 })
export class BacklogEntry {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ required: true, type: Number })
  public issue!: number;

  @prop({ required: true, type: String, enum: BACKLOG_OUTCOMES })
  public outcome!: BacklogOutcome;

  @prop({ type: String })
  public fingerprint?: string;

  public createdAt!: Date;

  public updatedAt!: Date;
}

export const BacklogEntryModel = database.model(BacklogEntry);
