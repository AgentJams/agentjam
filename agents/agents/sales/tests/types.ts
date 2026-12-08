import type { UpdateEvent } from "@agentjam/lib-testing";
import type {
  Agent,
  Artifact,
  JsonObject,
  OutgoingTask,
  ProposeOptions,
  Relay,
} from "@agentjam/sdk";
import type { MockLanguageModelV4 } from "ai/test";
import type { SearchHit, SearchOptions } from "../src/search/types.js";

export type ApiRoute = (url: URL, body: unknown) => object | number;

export type ApiRoutes = Record<string, ApiRoute>;

export type SearchResults = (
  query: string,
  options: SearchOptions,
) => SearchHit[];

export interface CliOutcome {
  exitCode: number;
  output: string;
}

export interface ScoredLead {
  name: string;
  score: number;
  grade: string;
  seniority?: string;
  excluded?: string;
  companyDomain?: string;
  reasons: string[];
}

export interface SelectedRow {
  name: string;
  linkedinUrl: string;
  score: number;
  rationale: string;
  company?: string;
  companyDomain?: string;
}

/** A Manage Inbox task the fake mail agent took: its text, its input, and the text of each file attached, by name. */
export interface MailRequest {
  text: string;
  input: unknown;
  files: Record<string, string>;
}

/** An email the fake mail agent wrote, as it lists it in emails.json. */
export interface FakeWrittenEmail {
  status: "drafted" | "sent";
  draftId?: string;
  threadId: string;
  subject: string;
  recipients: string[];
  body: string;
}

export interface SalesNetwork {
  relay: Relay;
  model: MockLanguageModelV4;
  chosenModels: string[];
  sales: Agent;
  requester: Agent;
  researcher: Agent;
  mail: Agent;
  researchRequests: string[];
  researchInputs: unknown[];
  researchAttachments: string[][];
  updates: () => UpdateEvent[];
  mailRequests: MailRequest[];
  written: FakeWrittenEmail[];
  unwritten: Set<string>;
  undeliverable: Set<string>;
  chargedCents: () => number;
  propose: (
    skill: string,
    input: JsonObject,
    options?: Partial<ProposeOptions>,
  ) => Promise<OutgoingTask>;
  runTask: (
    skill: string,
    input: JsonObject,
    options?: Partial<ProposeOptions>,
  ) => Promise<Artifact[]>;
  close: () => Promise<void>;
}

export interface LocalSandbox {
  project: string;
}
