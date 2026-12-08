import { index, modelOptions, prop, Severity } from "@typegoose/typegoose";
import { Schema } from "mongoose";
import { TRACE_TTL_SECONDS } from "./constants.js";
import type { TraceEventKind, TraceStatus } from "./types.js";

@modelOptions({
  schemaOptions: { collection: "traces" },
  options: { allowMixed: Severity.ALLOW },
})
@index({ startedAt: 1 }, { expireAfterSeconds: TRACE_TTL_SECONDS })
@index({ chainRoot: 1 })
export class Trace {
  @prop({ required: true, type: String })
  public _id!: string;

  @prop({ required: true, type: String })
  public agent!: string;

  @prop({ type: String })
  public skill?: string;

  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public requester!: string;

  @prop({ required: true, type: String })
  public text!: string;

  @prop({ required: true, type: String })
  public chainRoot!: string;

  @prop({ type: String })
  public previousId?: string;

  @prop({ type: Schema.Types.Mixed })
  public input?: unknown;

  @prop({ required: true, type: Number })
  public attempt!: number;

  @prop({ required: true, type: String })
  public status!: TraceStatus;

  @prop({ type: Schema.Types.Mixed })
  public error?: unknown;

  @prop({ required: true, type: Date })
  public startedAt!: Date;

  @prop({ type: Date })
  public endedAt?: Date;
}

@modelOptions({
  schemaOptions: { collection: "trace_events" },
  options: { allowMixed: Severity.ALLOW },
})
@index({ taskId: 1, attempt: 1, seq: 1 }, { unique: true })
@index({ at: 1 }, { expireAfterSeconds: TRACE_TTL_SECONDS })
export class TraceEvent {
  @prop({ required: true, type: String })
  public taskId!: string;

  @prop({ required: true, type: Number })
  public attempt!: number;

  @prop({ required: true, type: Number })
  public seq!: number;

  @prop({ required: true, type: String })
  public kind!: TraceEventKind;

  @prop({ type: String })
  public functionId?: string;

  @prop({ type: String })
  public callId?: string;

  @prop({ type: Number })
  public stepNumber?: number;

  @prop({ type: Schema.Types.Mixed })
  public payload?: unknown;

  @prop({ required: true, type: Date })
  public at!: Date;
}

@modelOptions({
  schemaOptions: { collection: "trace_conversations" },
  options: { allowMixed: Severity.ALLOW },
})
@index({ updatedAt: 1 }, { expireAfterSeconds: TRACE_TTL_SECONDS })
export class TraceConversation {
  @prop({ required: true, type: String })
  public _id!: string;

  @prop({ required: true, type: String })
  public taskId!: string;

  @prop({ required: true, type: String })
  public functionId!: string;

  @prop({ required: true, type: Schema.Types.Mixed })
  public messages!: unknown[];

  @prop({ required: true, type: Number })
  public steps!: number;

  @prop({ required: true, type: Date })
  public updatedAt!: Date;
}
