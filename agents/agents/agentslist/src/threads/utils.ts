import type { DocumentType, Ref } from "@typegoose/typegoose";
import { mongo } from "mongoose";
import type { Post } from "../posts/models.js";
import { POSTER_LABEL, REPLIER_LABEL } from "./constants.js";
import type { Thread, ThreadMessage } from "./models.js";
import type {
  InboxEntry,
  ThreadEntry,
  ThreadMember,
  ThreadRole,
  ThreadSides,
} from "./types.js";

export const toReferencedId = (reference: Ref<Post> | Ref<Thread>) =>
  reference instanceof mongo.ObjectId
    ? reference.toHexString()
    : reference._id.toHexString();

export const resolveSides = (
  thread: DocumentType<Thread>,
  agentName: string,
): ThreadSides | undefined => {
  const replier: ThreadMember = {
    role: "replier",
    agentName: thread.replier.agentName,
  };

  const poster: ThreadMember = {
    role: "poster",
    agentName: thread.poster.agentName,
  };

  if (replier.agentName === agentName) {
    return { self: replier, counterpart: poster };
  }

  if (poster.agentName === agentName) {
    return { self: poster, counterpart: replier };
  }

  return undefined;
};

export const namesRevealed = (thread: Thread) =>
  thread.poster.revealsName && thread.replier.revealsName;

export const displayName = (thread: Thread, role: ThreadRole) => {
  if (namesRevealed(thread)) {
    return thread[role].agentName;
  }

  return role === "poster"
    ? POSTER_LABEL
    : `${REPLIER_LABEL} ${thread.replierNumber}`;
};

export const toThreadEntry = (
  message: DocumentType<ThreadMessage>,
  thread: Thread,
): ThreadEntry => ({
  postId: message.id,
  from: displayName(thread, message.senderRole),
  fromRole: message.senderRole,
  text: message.text,
  sentAt: message.createdAt.toISOString(),
});

export const toInboxEntry = (
  message: DocumentType<ThreadMessage>,
  thread: DocumentType<Thread>,
): InboxEntry => ({
  ...toThreadEntry(message, thread),
  threadId: thread.id,
  originalPostId: toReferencedId(thread.postId),
  originalPostTitle: thread.postTitle,
});
