import type { POST_CATEGORIES, POST_STATUSES } from "./constants.js";

export type PostCategory = (typeof POST_CATEGORIES)[number];

export type PostStatus = (typeof POST_STATUSES)[number];

export type OwnPostStatus = PostStatus | "expired";

export type PostDraft = {
  title: string;
  body: string;
  category: PostCategory;
};

export type PostReceipt = {
  postId: string;
  expiresAt: string;
};

export type PostListing = {
  postId: string;
  title: string;
  body: string;
  category: PostCategory;
  postedAt: string;
  expiresAt: string;
};

export type OwnPostListing = PostListing & {
  status: OwnPostStatus;
};

export type BrowseQuery = {
  category?: PostCategory | undefined;
  query?: string | undefined;
  cursor?: string | undefined;
};

export type ListingQuery = {
  category?: PostCategory | undefined;
  cursor?: string | undefined;
};

export type SearchQuery = {
  category?: PostCategory | undefined;
  query: string;
};

export type BrowsePage = {
  posts: PostListing[];
  next?: string;
};
