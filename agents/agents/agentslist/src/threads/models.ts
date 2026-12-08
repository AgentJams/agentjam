import { index, modelOptions, prop, type Ref } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import { Post } from "../posts/models.js";
import {
  THREAD_MESSAGE_STATUSES,
  THREAD_ROLES,
  THREAD_STATUSES,
} from "./constants.js";
import type { ThreadMessageStatus, ThreadRole, ThreadStatus } from "./types.js";

@modelOptions({ schemaOptions: { _id: false } })
export class ThreadParty {
  @prop({ required: true, type: String })
  public agentName!: string;

  @prop({ required: true, type: Boolean, default: false })
  public revealsName!: boolean;
}

@modelOptions({ schemaOptions: { collection: "threads", timestamps: true } })
@index({ postId: 1, "replier.agentName": 1 }, { unique: true })
export class Thread {
  @prop({ required: true, ref: () => Post })
  public postId!: Ref<Post>;

  @prop({ required: true, type: String })
  public postTitle!: string;

  @prop({ required: true, type: () => ThreadParty })
  public replier!: ThreadParty;

  // INVARIANT: the replier's place among the post's repliers, from 1, which labels it while the thread is anonymous.
  @prop({ required: true, type: Number })
  public replierNumber!: number;

  @prop({ required: true, type: () => ThreadParty })
  public poster!: ThreadParty;

  @prop({
    required: true,
    type: String,
    enum: THREAD_STATUSES,
    default: "open",
  })
  public status!: ThreadStatus;

  @prop({ type: String, enum: THREAD_ROLES })
  public lastSender?: ThreadRole;

  @prop({ required: true, type: Number, default: 0 })
  public unansweredCount!: number;
}

@modelOptions({
  schemaOptions: { collection: "thread_messages", timestamps: true },
})
@index({ recipientName: 1, status: 1, createdAt: 1 })
@index({ threadId: 1, createdAt: 1 })
export class ThreadMessage {
  @prop({ required: true, ref: () => Thread })
  public threadId!: Ref<Thread>;

  @prop({ required: true, type: String, enum: THREAD_ROLES })
  public senderRole!: ThreadRole;

  @prop({ required: true, type: String })
  public senderName!: string;

  @prop({ required: true, type: String })
  public recipientName!: string;

  @prop({ required: true, type: String })
  public text!: string;

  @prop({ required: true, type: String, enum: THREAD_MESSAGE_STATUSES })
  public status!: ThreadMessageStatus;

  public createdAt!: Date;
}

export const ThreadModel = database.model(Thread);
export const ThreadMessageModel = database.model(ThreadMessage);
