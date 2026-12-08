import type { LanguageModel, ModelMessage, ToolSet, UserContent } from "ai";
import type { BilledTask, Clock, StepCount } from "../clock/types.js";

/** What every model loop of a task shares: its cancellation, its clock and the task it bills. */
export interface CrewContext {
  signal: AbortSignal;
  clock: Clock;
  task: BilledTask;
}

/** One piece of work a model does on its own, from a prompt to the closing tool that accepts it. */
export interface WorkerJob extends CrewContext {
  /** The `functionId` its model calls are traced under, `WORKER_NAME` unless it says otherwise. */
  name?: string;
  model: LanguageModel;
  instructions: string;
  prompt: UserContent;
  /** The toolbox's tools and the closing tool. INVARIANT: the toolbox's context holds this job's `steps`. */
  tools: ToolSet;
  steps: StepCount;
  /** Whether the closing tool has accepted the work. */
  done: () => boolean;
}

/** A director's conversation and how far it has come, which is saved after every step and picked up by a later attempt. */
export interface DirectorSession {
  messages: ModelMessage[];
  steps: StepCount;
  nudges: number;
}

/** The loop that runs a whole task: a director that works, hands pieces to workers, and calls the closing tool. */
export interface DirectorJob extends CrewContext {
  /** The `functionId` its model calls are traced under, and its conversation is kept by, `DIRECTOR_NAME` unless it says otherwise. */
  name?: string;
  model: LanguageModel;
  instructions: string;
  session: DirectorSession;
  /** The toolbox's tools, the tools that start workers, and the closing tool. INVARIANT: the toolbox's context holds the session's `steps`. */
  tools: ToolSet;
  /** What a director that stops without calling the closing tool is told. */
  nudge: string;
  maxNudges: number;
  /** Whether the closing tool has accepted the work. */
  done: () => boolean;
  /** Saves the session, so an attempt that is cut short can be picked up. */
  save: () => Promise<void>;
}
