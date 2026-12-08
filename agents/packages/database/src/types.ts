import type { ReturnModelType, types } from "@typegoose/typegoose";

export type ModelClass = types.AnyParamConstructor<unknown>;

export type Model<T extends ModelClass> = ReturnModelType<T>;

export interface IndexedModel {
  syncIndexes(): Promise<unknown>;
}

export type SearchIndex = {
  name: string;
  type: "search" | "vectorSearch";
  definition: Record<string, unknown>;
};

export type ListedSearchIndex = { name: string; latestDefinition?: unknown };

export interface SearchIndexedModel {
  createCollection(): Promise<unknown>;
  listSearchIndexes(): Promise<ListedSearchIndex[]>;
  createSearchIndex(index: SearchIndex): Promise<unknown>;
  updateSearchIndex(
    name: string,
    definition: Record<string, unknown>,
  ): Promise<unknown>;
  dropSearchIndex(name: string): Promise<unknown>;
}

export interface ModelOptions {
  /** The Atlas Search and Vector Search indexes to keep on the model's collection, each under its own name. */
  searchIndexes?: SearchIndex[];
}

export interface ConnectOptions {
  /** Whether to sync the models' search indexes, which needs a deployment with a search engine, such as Atlas. */
  searchIndexes?: boolean;
}
