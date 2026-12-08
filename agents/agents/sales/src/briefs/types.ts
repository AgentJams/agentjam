import type { SupportedModel } from "@agentjam/lib-models";
import type { ProspectingContext } from "../prospecting/types.js";

export interface BriefRequest {
  company: string;
  companyUrl?: string | undefined;
  offer?: string | undefined;
  model: SupportedModel;
}

export type BriefContext = Pick<ProspectingContext, "agent" | "task">;

export interface AccountBrief {
  company: string;
  companyUrl: string | null;
  brief: string;
}
