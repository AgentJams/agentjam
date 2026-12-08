import type { ModelFactory, SupportedModel } from "@agentjam/lib-models";
import type { Agent, Attachment, IncomingTask } from "@agentjam/sdk";
import type { EnrichedPerson } from "../enrichment/types.js";
import type { CustomerList } from "../leads/types.js";

/**
 * A prospect as a requester hands one back, such as one of the prospects in `prospect.json`. Its
 * email is a finding, a bare address or missing, and it keeps whatever other fields it came with.
 */
export interface ListedProspect {
  name: string;
  firstName?: string | null | undefined;
  lastName?: string | null | undefined;
  title?: string | null | undefined;
  company?: string | null | undefined;
  companyDomain?: string | null | undefined;
  linkedinUrl?: string | null | undefined;
  location?: string | null | undefined;
  phone?: string | null | undefined;
  email?: string | { address: string } | null | undefined;
  rationale?: string | null | undefined;
  [field: string]: unknown;
}

/** Who to find, the customer list they must resemble, when one was attached, and the chain's other files. */
export interface ProspectRequest {
  request?: string | undefined;
  company?: string | undefined;
  companyUrl?: string | undefined;
  limit: number;
  customers?: CustomerList | undefined;
  attachments: Attachment[];
  model: SupportedModel;
}

export interface ProspectingContext {
  modelFor: ModelFactory;
  agent: Agent;
  task: IncomingTask;
}

export type Prospect = EnrichedPerson & {
  rationale: string;
  score?: number | undefined;
};

export interface ProspectReport {
  icp: string;
  prospects: Prospect[];
}
