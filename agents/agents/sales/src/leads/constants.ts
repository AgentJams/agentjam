import { fileURLToPath } from "node:url";

export const CLI_SOURCE_DIR = fileURLToPath(
  new URL("../../template/leads/", import.meta.url),
);

// INVARIANT: these match LEADS, ICP, CUSTOMERS and PROSPECTS in template/leads/common.py.
export const LEADS_DIR = "leads";
export const ICP_FILE = "icp.json";
export const CUSTOMERS_FILE = "work/customers.jsonl";
export const PROSPECTS_FILE = "out/prospects.jsonl";

export const RESEARCH_DIR = "research";
export const INPUT_DIR = "input";
export const EXPORT_CSV_FILE = "out/prospects.csv";
export const EXPORT_XLSX_FILE = "out/prospects.xlsx";

export const CLI_TIMEOUT_MS = 60_000;
export const SNIPPET_CHARS = 600;
export const MAX_SLUG_CHARS = 48;

// INVARIANT: matches LINKEDIN_PROFILE in template/leads/common.py, so the host and the sandbox agree on who a URL names.
export const LINKEDIN_PROFILE_SLUG = /linkedin\.com\/in\/([^/?#]+)/i;
