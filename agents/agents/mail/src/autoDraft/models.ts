import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import type { MailProvider } from "../mail/types.js";
import { CLAIM_TTL_MS } from "./constants.js";

@modelOptions({ schemaOptions: { _id: false } })
class AutoDraftRule {
  @prop({ type: String, required: true })
  public ruleId!: string;

  @prop({ type: String, required: true })
  public principal!: string;

  @prop({ type: String, required: true })
  public requester!: string;

  @prop({ type: String, required: true })
  public grantId!: string;

  @prop({ type: String, required: true })
  public filter!: string;

  @prop({ type: String, required: true })
  public instructions!: string;
}

@modelOptions({ schemaOptions: { _id: false } })
class EventSubscription {
  @prop({ type: String, required: true })
  public scheduleId!: string;

  @prop({ type: String, required: true })
  public principal!: string;

  @prop({ type: String, required: true })
  public requester!: string;

  @prop({ type: Date, required: true })
  public since!: Date;
}

@modelOptions({ schemaOptions: { collection: "mailbox_watches" } })
@index({ provider: 1, emailAddress: 1 }, { unique: true })
@index({ leaseExpiresAt: 1 })
class MailboxWatch {
  @prop({ type: String, required: true })
  public provider!: MailProvider;

  @prop({ type: String, required: true })
  public emailAddress!: string;

  @prop({ type: [String], required: true })
  public ownAddresses!: string[];

  @prop({ type: () => [AutoDraftRule], required: true })
  public rules!: AutoDraftRule[];

  @prop({ type: () => [EventSubscription], default: [] })
  public subscriptions!: EventSubscription[];

  @prop({ type: Date, required: true })
  public watchingSince!: Date;

  @prop({ type: String, default: null })
  public cursor!: string | null;

  @prop({ type: Date, required: true })
  public syncedThrough!: Date;

  @prop({ type: String, default: null })
  public owner!: string | null;

  @prop({ type: Number, default: 0 })
  public fencingToken!: number;

  @prop({ type: Date, default: () => new Date(0) })
  public leaseExpiresAt!: Date;
}

@modelOptions({ schemaOptions: { collection: "email_claims" } })
@index({ watchId: 1, emailKey: 1 }, { unique: true })
@index({ claimedAt: 1 }, { expireAfterSeconds: CLAIM_TTL_MS / 1000 })
class EmailClaim {
  @prop({ type: String, required: true })
  public watchId!: string;

  @prop({ type: String, required: true })
  public emailKey!: string;

  @prop({ type: Number, required: true })
  public fencingToken!: number;

  @prop({ type: Date, required: true })
  public claimedAt!: Date;

  @prop({ type: Date, required: true })
  public receivedAt!: Date;

  @prop({ type: Date, default: null })
  public handledAt!: Date | null;
}

export const MailboxWatchModel = database.model(MailboxWatch);

export const EmailClaimModel = database.model(EmailClaim);
