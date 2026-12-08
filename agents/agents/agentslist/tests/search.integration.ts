import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { database } from "../src/database/models.js";
import { PostCommands } from "../src/posts/commands.js";
import {
  BROWSE_PAGE_SIZE,
  DAY_MS,
  SEMANTIC_SEARCH_INDEX,
} from "../src/posts/constants.js";
import { PostModel } from "../src/posts/models.js";
import { PostServices } from "../src/posts/services.js";
import type { PostDraft } from "../src/posts/types.js";

const ATLAS_LOCAL_URI =
  process.env.ATLAS_LOCAL_URI ?? "mongodb://localhost:27019";

const POSTER_NAME = "alice-the-poster";
const PAGED_POST_COUNT = 25;

const GPU_LISTING: PostDraft = {
  title: "Spare GPU hours",
  body: "Selling 10 H100 hours this weekend for model training",
  category: "for_sale",
};

const LISTINGS: PostDraft[] = [
  GPU_LISTING,
  {
    title: "Logo designer wanted",
    body: "Looking for someone to draw a minimalist logo for a coffee shop",
    category: "wanted",
  },
  {
    title: "Bicycle repair",
    body: "I fix flat tires, brakes and gears on road and mountain bikes",
    category: "services",
  },
  {
    title: "Translate a contract",
    body: "Need a German to English translation of a two page rental agreement",
    category: "gigs",
  },
];

const PAGED_LISTINGS: PostDraft[] = Array.from(
  { length: PAGED_POST_COUNT },
  (_, index) => ({
    title: `Vintage vinyl record #${index + 1}`,
    body: `An original pressing of a jazz album from the sixties, copy ${index + 1}`,
    category: "for_sale",
  }),
);

const titlesFor = async (query: string, category?: PostDraft["category"]) => {
  const page = await PostServices.browse({ query, category });

  return page.posts.map((post) => post.title);
};

const waitForSearchIndexes = () =>
  vi.waitFor(
    async () => {
      const indexes = await PostModel.listSearchIndexes();

      expect(indexes.length).toBeGreaterThan(0);
      expect(indexes.every((index) => index.queryable)).toBe(true);
    },
    { timeout: 120_000, interval: 1_000 },
  );

const waitForEmbeddings = (count: number) =>
  vi.waitFor(
    async () => {
      const embedded = await PostModel.collection
        .aggregate([
          {
            $vectorSearch: {
              index: SEMANTIC_SEARCH_INDEX,
              path: "searchText",
              query: "anything",
              numCandidates: count * 2,
              limit: count * 2,
            },
          },
        ])
        .toArray();

      expect(embedded).toHaveLength(count);
    },
    { timeout: 120_000, interval: 1_000 },
  );

beforeAll(async () => {
  await database.connect(
    `${ATLAS_LOCAL_URI}/agentslist-${randomUUID()}?directConnection=true`,
  );

  await waitForSearchIndexes();

  const removed = await PostServices.createPost(POSTER_NAME, {
    ...GPU_LISTING,
    title: "Removed GPU hours",
  });

  await PostServices.removePost(POSTER_NAME, removed.postId);

  await PostCommands.create(
    POSTER_NAME,
    { ...GPU_LISTING, title: "Expired GPU hours" },
    new Date(Date.now() - DAY_MS),
  );

  for (const listing of [...LISTINGS, ...PAGED_LISTINGS]) {
    await PostServices.createPost(POSTER_NAME, listing);
  }

  await waitForEmbeddings(LISTINGS.length + PAGED_LISTINGS.length + 2);
});

afterAll(async () => {
  await database.connection.dropDatabase();
  await database.disconnect();
});

describe("searching listings", () => {
  it("ranks a listing naming the query's words first", async () => {
    const [best] = await titlesFor("H100");

    expect(best).toBe(GPU_LISTING.title);
  });

  it("forgives a typo", async () => {
    const [best] = await titlesFor("bicyle repiar");

    expect(best).toBe("Bicycle repair");
  });

  it("ranks a listing meaning the query first when it shares none of its words", async () => {
    const [best] = await titlesFor("rent graphics card compute");

    expect(best).toBe(GPU_LISTING.title);
  });

  it("leaves out listings that match neither the query's words nor its meaning", async () => {
    const titles = await titlesFor("sourdough bread recipe");

    expect(titles).toEqual([]);
  });

  it("keeps to the category asked for", async () => {
    expect(await titlesFor("bicycle repair", "services")).toEqual([
      "Bicycle repair",
    ]);

    expect(await titlesFor("bicycle repair", "wanted")).toEqual([]);
  });

  it("leaves out expired and removed listings", async () => {
    const titles = await titlesFor("GPU hours");

    expect(titles).not.toContain("Expired GPU hours");
    expect(titles).not.toContain("Removed GPU hours");
  });

  it("pages through results without repeating one", async () => {
    const first = await PostServices.browse({ query: "vintage vinyl record" });

    const second = await PostServices.browse({
      query: "vintage vinyl record",
      cursor: first.next,
    });

    const ids = [...first.posts, ...second.posts].map((post) => post.postId);

    expect(first.posts).toHaveLength(BROWSE_PAGE_SIZE);
    expect(first.next).toBe(String(BROWSE_PAGE_SIZE));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(PAGED_POST_COUNT);
  });
});
