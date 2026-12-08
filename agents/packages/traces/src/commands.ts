import type { ModelMessage } from "ai";
import mongoose from "mongoose";
import type {
  Conversation,
  ErrorRecord,
  OpenedTrace,
  StoredConversation,
  TraceEventRecord,
  TraceModels,
  TraceStatus,
} from "./types.js";
import { conversationId } from "./utils.js";

/**
 * Keeps an agent's traces in its own MongoDB: one document per task, its events in order, and the latest
 * conversation of each model loop a follow-up can restore. Everything expires 30 days after it was written.
 */
export class MongoTraceStore {
  constructor(private readonly models: TraceModels) {}

  public isConnected() {
    return (
      this.models.traces.db.readyState === mongoose.ConnectionStates.connected
    );
  }

  public async open({ taskId, attempt, ...trace }: OpenedTrace) {
    await this.models.traces.updateOne(
      { _id: taskId },
      {
        $setOnInsert: { ...trace, startedAt: new Date() },
        $set: { attempt, status: "running" },
        $unset: { endedAt: "", error: "" },
      },
      { upsert: true },
    );
  }

  public async append(events: TraceEventRecord[]) {
    await this.models.events.insertMany(events, { ordered: false });
  }

  public async saveConversation(
    taskId: string,
    functionId: string,
    { messages, steps }: StoredConversation,
  ) {
    await this.models.conversations.replaceOne(
      { _id: conversationId(taskId, functionId) },
      { taskId, functionId, messages, steps, updatedAt: new Date() },
      { upsert: true },
    );
  }

  public async close(
    taskId: string,
    status: TraceStatus,
    error: ErrorRecord | undefined,
  ) {
    await this.models.traces.updateOne(
      { _id: taskId },
      { $set: { status, endedAt: new Date(), ...(error && { error }) } },
    );
  }

  public async trace(taskId: string) {
    return this.models.traces.findById(taskId).lean();
  }

  public async events(taskId: string) {
    return this.models.events
      .find({ taskId })
      .sort({ attempt: 1, seq: 1 })
      .lean();
  }

  public async conversations(taskId: string) {
    return this.models.conversations.find({ taskId }).lean();
  }

  public async records(taskId: string) {
    const records = await this.models.events
      .find({ taskId, kind: "record" })
      .sort({ attempt: 1, seq: 1 })
      .lean();

    return records.map(({ payload }) => payload);
  }

  public async conversation(
    taskId: string,
    functionId: string,
  ): Promise<Conversation | undefined> {
    const stored = await this.models.conversations
      .findById(conversationId(taskId, functionId))
      .lean();

    if (!stored) return undefined;

    return { messages: stored.messages as ModelMessage[], steps: stored.steps };
  }
}
