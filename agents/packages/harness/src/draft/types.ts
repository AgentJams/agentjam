import type { LanguageModel, UserContent } from "ai";
import type { z } from "zod";
import type { BilledTask, Clock } from "../clock/types.js";

/** How a model returns an object: through the provider's structured outputs, or as JSON text the agent validates. */
export type DraftOutput = "structured" | "json";

/** An object a model wrote as JSON text: the object when it matches its schema, or how it doesn't. */
export interface ObjectDraft<Value> {
  value: Value | undefined;
  issues: string[];
}

export interface DraftRequest<Value> {
  /** The `functionId` its model calls are traced under, `DRAFT_NAME` unless it says otherwise. */
  name?: string;
  model: LanguageModel;
  output: DraftOutput;
  schema: z.ZodType<Value>;
  /** What the object is called in what is sent back to the model, such as "brief". */
  noun: string;
  instructions: string;
  prompt: UserContent;
  maxDrafts: number;
  /** What else is wrong with an object its schema accepts, each sent back to the model to fix. */
  problems: (value: Value) => string[];
  signal: AbortSignal;
  task: BilledTask;
  /** The task's clock, which the model calls' cost is counted against, when the task has one. */
  clock: Clock | undefined;
}
