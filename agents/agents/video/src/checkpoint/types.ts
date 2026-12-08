import type { IncomingTask, LabeledContent } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { CHECKPOINT_LEVELS } from "./constants.js";

export type CheckpointLevel = (typeof CHECKPOINT_LEVELS)[number];

export type CheckpointKey = "script" | "style" | "storyboard" | "edit";

export interface CheckpointOption {
  id: string;
  description: string;
}

export interface CheckpointPresentation {
  artifacts: LabeledContent[];
  question: string;
  options: CheckpointOption[];
}

export const replySchema = z.object({
  action: z
    .enum(["approve", "choose", "revise"])
    .describe(
      "approve when the requester is happy to go on, choose when they picked one of the options, " +
        "and revise when they asked for changes",
    ),
  optionId: z
    .string()
    .nullable()
    .describe(
      "The id of the option the requester picked, when the action is choose",
    ),
  notes: z
    .string()
    .nullable()
    .describe(
      "Every change the requester asked for, in full, when the action is revise",
    ),
  sceneNumbers: z
    .array(z.number().int())
    .describe(
      "The numbers of the scenes the changes are about, or empty when they're about all of them",
    ),
  changesNarration: z
    .boolean()
    .describe(
      "Whether the changes rewrite what the narrator says, rather than only what's on screen",
    ),
});

export type ParsedReply = z.infer<typeof replySchema>;

export type CheckpointDecision =
  | { action: "approve" }
  | { action: "choose"; optionId: string }
  | {
      action: "revise";
      notes: string;
      sceneNumbers: number[];
      changesNarration: boolean;
    };

export type ChangeDecision = Exclude<CheckpointDecision, { action: "approve" }>;

export interface CheckpointAnswer {
  decision: CheckpointDecision;
  reply: string | null;
}

export interface CheckpointRecord extends CheckpointAnswer {
  key: CheckpointKey;
  round: number;
  alternatives: string[];
}

export interface CheckpointContext {
  task: IncomingTask;
  model: LanguageModel;
  pause?: (<T>(wait: () => Promise<T>) => Promise<T>) | undefined;
}

export interface CheckpointLoop<T> {
  key: CheckpointKey;
  state: T;
  present: (state: T) => CheckpointPresentation;
  apply: (state: T, decision: ChangeDecision) => Promise<T>;
}

export interface CheckpointOutcome<T> {
  state: T;
  records: CheckpointRecord[];
}
