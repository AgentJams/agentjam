import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import {
  CONVERSATION_PURPOSES,
  CONVERSATION_TTL_SECONDS,
} from "./constants.js";
import type { ConversationPurpose } from "./types.js";

@modelOptions({ schemaOptions: { collection: "pullRequestConversations" } })
@index({ principal: 1, repositoryId: 1, pullRequest: 1 }, { unique: true })
@index({ principal: 1, repositoryId: 1, purpose: 1, openedAt: -1 })
@index({ openedAt: 1 }, { expireAfterSeconds: CONVERSATION_TTL_SECONDS })
export class PullRequestConversation {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: Number })
  public repositoryId!: number;

  @prop({ required: true, type: Number })
  public pullRequest!: number;

  @prop({ required: true, type: String })
  public sessionId!: string;

  @prop({ required: true, type: String })
  public branch!: string;

  @prop({ required: true, type: String, enum: CONVERSATION_PURPOSES })
  public purpose!: ConversationPurpose;

  @prop({ required: true, type: Date })
  public openedAt!: Date;
}

export const PullRequestConversationModel = database.model(
  PullRequestConversation,
);
