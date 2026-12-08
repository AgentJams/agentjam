import type { DocumentType } from "@typegoose/typegoose";
import type { Post } from "./models.js";
import type { OwnPostListing, PostListing } from "./types.js";

export const toListing = (post: DocumentType<Post>): PostListing => ({
  postId: post.id,
  title: post.title,
  body: post.body,
  category: post.category,
  postedAt: post.createdAt.toISOString(),
  expiresAt: post.expiresAt.toISOString(),
});

export const toOwnListing = (
  post: DocumentType<Post>,
  now: Date,
): OwnPostListing => ({
  ...toListing(post),
  status:
    post.status === "active" && post.expiresAt <= now ? "expired" : post.status,
});
