import type { Budget } from "@agentjam/lib-harness";
import { ICP_SKILL, LEAD_SCORING_SKILL } from "../craft/constants.js";

export const SELECTION_BUDGET: Budget = {
  targetMs: 4 * 60_000,
  ceilingMs: 8 * 60_000,
  maxCents: 40,
  pricedAt: "gpt-6-luna",
};

export const MAX_SELECTION_STEPS = 40;
export const MAX_NUDGES = 2;
export const MAX_SUBMISSION_REFUSALS = 2;
export const GRACE_STEPS = 2;
export const MAX_LISTED_PROBLEMS = 8;

export const MAX_RESEARCH_REQUESTS = 2;
export const DEFAULT_SEARCH_RESULTS = 10;
export const MAX_SEARCH_RESULTS = 25;
export const OVERSAMPLE = 3;

export const SAMPLE_LEADS = 3;
export const WEB_SNIPPET_CHARS = 300;
export const MAX_FINDINGS_CHARS = 6000;

export const CLOSING_TOOL = "submitProspects";
export const EARLIER_LEADS = "earlier";
export const SELECTION_SKILLS = [ICP_SKILL, LEAD_SCORING_SKILL];

export const CUSTOMER_LIST_EXTENSIONS = ["csv", "tsv", "xlsx", "json", "jsonl"];
export const CUSTOMER_LIST_FORMATS = "CSV, TSV, XLSX, JSON or JSONL";
export const DEFAULT_CUSTOMER_LIST_EXTENSION = "csv";
export const MAX_CUSTOMER_LIST_BYTES = 5 * 1024 * 1024;

export const NO_ICP_SUMMARY =
  "The research ran out of time before its ideal customer profile was summarised.";
