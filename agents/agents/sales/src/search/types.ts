import type { PersonEntity } from "exa-js";

export interface SearchOptions {
  numResults: number;
  category?: "people" | "company";
}

export interface SearchHit {
  title: string;
  url: string;
  text: string;
  person?: PersonEntity["properties"] | undefined;
}
