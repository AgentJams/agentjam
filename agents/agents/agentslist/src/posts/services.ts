import { AgentDeclinedError } from "@agentjam/sdk";
import type { DocumentType } from "@typegoose/typegoose";
import { isValidObjectId } from "mongoose";
import { REMOVE_POST_SKILL } from "../agent/constants.js";
import { MAX_ACTIVE_POSTS } from "../ratelimits/constants.js";
import { PostCommands } from "./commands.js";
import {
  BROWSE_PAGE_SIZE,
  DAY_MS,
  MAX_SEARCH_RESULTS,
  OWN_POSTS_LIMIT,
  POST_TTL_DAYS,
} from "./constants.js";
import type { Post } from "./models.js";
import type {
  BrowsePage,
  BrowseQuery,
  ListingQuery,
  OwnPostListing,
  PostDraft,
  PostReceipt,
  SearchQuery,
} from "./types.js";
import { toListing, toOwnListing } from "./utils.js";

class Services {
  public async assertCanPost(posterName: string) {
    const openCount = await PostCommands.countOpenByPoster(
      posterName,
      new Date(),
    );

    if (openCount >= MAX_ACTIVE_POSTS) {
      throw new AgentDeclinedError(
        `You already have ${MAX_ACTIVE_POSTS} active posts. Take one down with the "${REMOVE_POST_SKILL}" skill before posting again`,
      );
    }
  }

  public async createPost(
    posterName: string,
    draft: PostDraft,
  ): Promise<PostReceipt> {
    const expiresAt = new Date(Date.now() + POST_TTL_DAYS * DAY_MS);
    const post = await PostCommands.create(posterName, draft, expiresAt);

    return { postId: post.id, expiresAt: expiresAt.toISOString() };
  }

  public browse({ query, ...listing }: BrowseQuery): Promise<BrowsePage> {
    return query
      ? this.search({ query, category: listing.category }, listing.cursor)
      : this.list(listing);
  }

  public async listOwn(posterName: string): Promise<OwnPostListing[]> {
    const now = new Date();
    const posts = await PostCommands.findByPoster(posterName, OWN_POSTS_LIMIT);

    return posts.map((post) => toOwnListing(post, now));
  }

  public async removePost(posterName: string, postId: string) {
    const removed = isValidObjectId(postId)
      ? await PostCommands.remove(postId, posterName)
      : null;

    if (!removed) {
      throw new AgentDeclinedError(`You have no active post "${postId}"`);
    }
  }

  public async findOpenPost(postId: string): Promise<DocumentType<Post>> {
    const post = isValidObjectId(postId)
      ? await PostCommands.findOpen(postId, new Date())
      : null;

    if (!post) {
      throw new AgentDeclinedError(
        `No open post "${postId}". It may have expired or been removed`,
      );
    }

    return post;
  }

  public async numberReplier(postId: string): Promise<number> {
    const post = await PostCommands.countReplier(postId);

    if (!post) {
      throw new AgentDeclinedError(`No post "${postId}"`);
    }

    return post.replierCount;
  }

  private async list(query: ListingQuery): Promise<BrowsePage> {
    if (query.cursor && !isValidObjectId(query.cursor)) {
      throw new AgentDeclinedError(`Unknown cursor "${query.cursor}"`);
    }

    const posts = await PostCommands.findOpenPage(
      query,
      new Date(),
      BROWSE_PAGE_SIZE + 1,
    );

    const page = posts.slice(0, BROWSE_PAGE_SIZE);
    const last = page.at(-1);

    return {
      posts: page.map(toListing),
      ...(posts.length > BROWSE_PAGE_SIZE && last ? { next: last.id } : {}),
    };
  }

  private async search(
    query: SearchQuery,
    cursor: string | undefined,
  ): Promise<BrowsePage> {
    const offset = cursor === undefined ? 0 : Number(cursor);

    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset >= MAX_SEARCH_RESULTS
    ) {
      throw new AgentDeclinedError(`Unknown cursor "${cursor}"`);
    }

    const posts = await PostCommands.searchOpenPage(
      query,
      new Date(),
      offset,
      BROWSE_PAGE_SIZE + 1,
    );

    const next = offset + BROWSE_PAGE_SIZE;

    const hasMore =
      posts.length > BROWSE_PAGE_SIZE && next < MAX_SEARCH_RESULTS;

    return {
      posts: posts.slice(0, BROWSE_PAGE_SIZE).map(toListing),
      ...(hasMore ? { next: String(next) } : {}),
    };
  }
}

export const PostServices = new Services();
