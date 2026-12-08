import type { MarkdownPromptRenderer } from "@4arch/strompt";
import type { Clock } from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";

/**
 * What a task that runs the research loop is for. Each kind plans its ledger, directs its
 * researchers and shapes its report in its own way, and all share the loop, its checks and its budget.
 */
export type ResearchKind =
  | "research"
  | "analysis"
  | "factCheck"
  | "literature"
  | "comparison"
  | "digest";

/** The kinds Deep Research chooses among from the request, which leaves out Research Digest's. */
export type ReportKind = Exclude<ResearchKind, "digest">;

export const kindChoiceSchema = z.object({
  kind: z.enum([
    "research",
    "analysis",
    "factCheck",
    "literature",
    "comparison",
  ] satisfies ReportKind[]),
});

/** What the model that chooses a task's kind is given, and what its calls are billed to. */
export interface KindRequest {
  model: LanguageModel;
  task: IncomingTask;
  /** The names of the attached files the sandbox took, which an analysis needs at least one of. */
  files: string[];
  clock: Clock;
}

/** A section of a prompt under construction, which a kind adds its own subsection to. */
export type PromptSection = Parameters<
  NonNullable<Parameters<MarkdownPromptRenderer["section"]>[1]>
>[0];

export const deliverableSchema = z.enum([
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "csv",
  "dashboard",
]);

/** A file a requester can ask for beside the report, which `res export` makes. */
export type Deliverable = z.infer<typeof deliverableSchema>;

/** What a deliverable is called, the ending its file has under out/, and how the director makes it. */
export interface DeliverableGuide {
  name: string;
  extension: string;
  make: string;
}
