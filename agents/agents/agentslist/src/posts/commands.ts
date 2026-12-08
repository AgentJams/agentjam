import {
  MAX_SEARCH_RESULTS,
  MIN_SEMANTIC_SCORE,
  RERANK_MODEL,
  RERANKS_SEARCH,
  SEMANTIC_SEARCH_INDEX,
  TEXT_SEARCH_INDEX,
} from "./constants.js";
import { PostModel, type Post } from "./models.js";
import type { ListingQuery, PostDraft, SearchQuery } from "./types.js";

class Commands {
  public create(posterName: string, draft: PostDraft, expiresAt: Date) {
    return PostModel.create({
      ...draft,
      searchText: `${draft.title}\n\n${draft.body}`,
      posterName,
      expiresAt,
    });
  }

  public findOpen(postId: string, now: Date) {
    return PostModel.findOne({
      _id: postId,
      status: "active",
      expiresAt: { $gt: now },
    });
  }

  public countReplier(postId: string) {
    return PostModel.findByIdAndUpdate(
      postId,
      { $inc: { replierCount: 1 } },
      { returnDocument: "after" },
    );
  }

  public countOpenByPoster(posterName: string, now: Date) {
    return PostModel.countDocuments({
      posterName,
      status: "active",
      expiresAt: { $gt: now },
    });
  }

  public findOpenPage(
    { category, cursor }: ListingQuery,
    now: Date,
    limit: number,
  ) {
    return PostModel.find({
      status: "active",
      expiresAt: { $gt: now },
      ...(category ? { category } : {}),
      ...(cursor ? { _id: { $lt: cursor } } : {}),
    })
      .sort({ _id: -1 })
      .limit(limit);
  }

  /**
   * Ranks the open posts matching a query by fusing a full-text search of their titles and bodies with a
   * semantic search of what they mean, by reciprocal rank fusion. A post only the semantic search found is kept
   * when its similarity to the query reaches `MIN_SEMANTIC_SCORE`, since that search ranks every post. In prod,
   * Voyage AI's reranker then reorders the posts kept by how well each answers the query.
   *
   * Precondition: both search indexes exist and are queryable, which needs Atlas or Atlas Local. In prod, the
   * cluster runs MongoDB 9.0 or later on a dedicated tier, with Native Reranking enabled in its project.
   *
   * @param query The words to search for, and the category to keep to, if any.
   * @param now The time a post must expire after to be open.
   * @param offset How many of the best-ranked posts to skip.
   * @param limit How many posts to return after them.
   * @return The posts, best-ranked first.
   */
  public async searchOpenPage(
    { category, query }: SearchQuery,
    now: Date,
    offset: number,
    limit: number,
  ) {
    // WARNING: every page must fuse the same candidates, since fusing a longer list of either search reorders the
    // posts both found, so a page sized to its own offset repeats and skips posts of the pages before it.
    const candidates = MAX_SEARCH_RESULTS;

    // WARNING: Mongoose's pipeline types have no $rankFusion stage, so the pipeline runs on the driver's collection.
    const cursor = PostModel.collection.aggregate<Post>([
      {
        $rankFusion: {
          input: {
            pipelines: {
              semantic: [
                {
                  $vectorSearch: {
                    index: SEMANTIC_SEARCH_INDEX,
                    path: "searchText",
                    query,
                    filter: {
                      status: "active",
                      expiresAt: { $gt: now },
                      ...(category ? { category } : {}),
                    },
                    numCandidates: candidates * 10,
                    limit: candidates,
                  },
                },
              ],
              lexical: [
                {
                  $search: {
                    index: TEXT_SEARCH_INDEX,
                    compound: {
                      must: [
                        {
                          text: {
                            query,
                            path: ["title", "body"],
                            fuzzy: { maxEdits: 1 },
                          },
                        },
                      ],
                      filter: [
                        { equals: { path: "status", value: "active" } },
                        { range: { path: "expiresAt", gt: now } },
                        ...(category
                          ? [{ equals: { path: "category", value: category } }]
                          : []),
                      ],
                    },
                  },
                },
                { $limit: candidates },
              ],
            },
          },
          scoreDetails: true,
        },
      },
      // WARNING: $rankFusion refuses a filter on the semantic search's score inside its pipeline, so the filter reads
      // each pipeline's score from the fused score details, where a pipeline that didn't find the post has no value.
      {
        $set: {
          relevance: {
            $getField: { field: "details", input: { $meta: "scoreDetails" } },
          },
        },
      },
      {
        $match: {
          relevance: {
            $elemMatch: {
              $or: [
                { inputPipelineName: "lexical", value: { $exists: true } },
                {
                  inputPipelineName: "semantic",
                  value: { $gte: MIN_SEMANTIC_SCORE },
                },
              ],
            },
          },
        },
      },
      { $unset: "relevance" },
      ...(RERANKS_SEARCH
        ? [
            {
              $rerank: {
                query: { text: query },
                path: "searchText",
                numDocsToRerank: candidates,
                model: RERANK_MODEL,
              },
            },
          ]
        : []),
      { $skip: offset },
      { $limit: limit },
    ]);

    return (await cursor.toArray()).map((post) => PostModel.hydrate(post));
  }

  public findByPoster(posterName: string, limit: number) {
    return PostModel.find({ posterName }).sort({ _id: -1 }).limit(limit);
  }

  public remove(postId: string, posterName: string) {
    return PostModel.findOneAndUpdate(
      { _id: postId, posterName, status: "active" },
      { $set: { status: "removed" } },
      { returnDocument: "after" },
    );
  }
}

export const PostCommands = new Commands();
