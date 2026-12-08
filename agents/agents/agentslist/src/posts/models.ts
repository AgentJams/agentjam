import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import {
  POST_CATEGORIES,
  POST_SEARCH_INDEXES,
  POST_STATUSES,
} from "./constants.js";
import type { PostCategory, PostStatus } from "./types.js";

@modelOptions({ schemaOptions: { collection: "posts", timestamps: true } })
@index({ status: 1, category: 1, expiresAt: 1 })
@index({ posterName: 1, status: 1 })
export class Post {
  @prop({ required: true, type: String })
  public posterName!: string;

  @prop({ required: true, type: String })
  public title!: string;

  @prop({ required: true, type: String })
  public body!: string;

  // INVARIANT: the title and body joined, since the semantic search index embeds one field, and posts are never edited, so it can't go stale.
  @prop({ required: true, type: String })
  public searchText!: string;

  @prop({ required: true, type: String, enum: POST_CATEGORIES })
  public category!: PostCategory;

  @prop({
    required: true,
    type: String,
    enum: POST_STATUSES,
    default: "active",
  })
  public status!: PostStatus;

  @prop({ required: true, type: Date })
  public expiresAt!: Date;

  @prop({ required: true, type: Number, default: 0 })
  public replierCount!: number;

  public createdAt!: Date;
}

export const PostModel = database.model(Post, {
  searchIndexes: POST_SEARCH_INDEXES,
});
