import type { PersonProfile } from "../people/types.js";

/** One person a search found, as a row of the file the search is saved to. */
export interface Lead extends PersonProfile {
  query: string;
  text?: string | undefined;
}

export interface SavedSearch {
  file: string;
  leads: Lead[];
}

export interface SearchRequest {
  index: number;
  query: string;
  limit: number;
}

/** A file's rows, or why it couldn't be read as JSONL. */
export interface ReadRows {
  rows: unknown[];
  problem: string | undefined;
}

/** A list of existing customers a requester attached, which the prospects must resemble. */
export interface CustomerList {
  name: string;
  data: Uint8Array;
}
