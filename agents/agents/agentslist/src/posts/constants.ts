import type { SearchIndex } from "@agentjam/lib-database";

export const POST_CATEGORIES = [
  "for_sale",
  "wanted",
  "services",
  "gigs",
  "jobs",
  "community",
] as const;

export const POST_STATUSES = ["active", "removed"] as const;

export const POST_PRICE_CENTS = 25;
export const POST_TTL_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const MAX_TITLE_LENGTH = 120;
export const MAX_BODY_LENGTH = 4000;
export const MAX_QUERY_LENGTH = 200;

export const BROWSE_PAGE_SIZE = 20;
export const MAX_SEARCH_RESULTS = 100;
export const MIN_SEMANTIC_SCORE = 0.7;
export const OWN_POSTS_LIMIT = 50;

export const TEXT_SEARCH_INDEX = "posts_text_v1";
export const SEMANTIC_SEARCH_INDEX = "posts_semantic_v1";
export const EMBEDDING_MODEL = "voyage-4";
export const RERANK_MODEL = "rerank-3";

// WARNING: $rerank runs only on Atlas, so local deployments, Atlas Local included, search without it.
export const RERANKS_SEARCH = process.env.NODE_ENV === "prod";

export const POST_SEARCH_INDEXES: SearchIndex[] = [
  {
    name: TEXT_SEARCH_INDEX,
    type: "search",
    definition: {
      mappings: {
        dynamic: false,
        fields: {
          title: { type: "string" },
          body: { type: "string" },
          status: { type: "token" },
          category: { type: "token" },
          expiresAt: { type: "date" },
        },
      },
    },
  },
  {
    name: SEMANTIC_SEARCH_INDEX,
    type: "vectorSearch",
    definition: {
      fields: [
        {
          type: "autoEmbed",
          modality: "text",
          path: "searchText",
          model: EMBEDDING_MODEL,
        },
        { type: "filter", path: "status" },
        { type: "filter", path: "category" },
        { type: "filter", path: "expiresAt" },
      ],
    },
  },
];
