import type { SupportedModel } from "@agentjam/lib-models";
import type { Attachment } from "@agentjam/sdk";

/** How a Deep Research task is proposed: the model it runs on, the signal that cancels it, and the files it reads. */
export interface ResearchOptions {
  model: SupportedModel;
  signal: AbortSignal;
  attachments?: Attachment[];
}
