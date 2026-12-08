import { isDuplicateKeyError } from "@agentjam/lib-database";
import { AgentDeclinedError, type Agent } from "@agentjam/sdk";
import type { DocumentType } from "@typegoose/typegoose";
import { isValidObjectId } from "mongoose";
import { PostServices } from "../posts/services.js";
import {
  HOUR_MS,
  MAX_UNANSWERED,
  MESSAGES_PER_THREAD_PER_HOUR,
  NEW_THREADS_PER_HOUR,
} from "../ratelimits/constants.js";
import { RateLimitServices } from "../ratelimits/services.js";
import { SubscriptionServices } from "../subscriptions/services.js";
import { ThreadCommands } from "./commands.js";
import { INBOX_LIMIT, THREAD_HISTORY_LIMIT } from "./constants.js";
import type { Thread } from "./models.js";
import type {
  InboxEntry,
  SentReply,
  ThreadSides,
  ThreadView,
} from "./types.js";
import {
  displayName,
  namesRevealed,
  resolveSides,
  toInboxEntry,
  toReferencedId,
  toThreadEntry,
} from "./utils.js";

class Services {
  public async reply(
    agent: Agent,
    senderName: string,
    postId: string,
    text: string,
    revealName: boolean,
  ): Promise<SentReply> {
    const thread = await this.threadForReply(senderName, postId);

    return this.storeMessage(agent, thread, senderName, text, revealName);
  }

  public async readInbox(agentName: string): Promise<InboxEntry[]> {
    const messages = await ThreadCommands.findUnread(agentName, INBOX_LIMIT);

    const threadIds = [
      ...new Set(messages.map(({ threadId }) => toReferencedId(threadId))),
    ];

    const threads = await ThreadCommands.findByIds(threadIds);
    const threadsById = new Map(threads.map((thread) => [thread.id, thread]));

    await ThreadCommands.markRead(messages.map((message) => message.id));

    return messages.flatMap((message) => {
      const thread = threadsById.get(toReferencedId(message.threadId));

      return thread ? [toInboxEntry(message, thread)] : [];
    });
  }

  public async readThread(
    agentName: string,
    threadId: string,
  ): Promise<ThreadView> {
    const { thread, sides } = await this.findThreadFor(agentName, threadId);

    const messages = await ThreadCommands.findLatestMessages(
      thread.id,
      THREAD_HISTORY_LIMIT,
    );

    const unread = messages.filter(
      ({ recipientName, status }) =>
        recipientName === agentName && status === "unread",
    );

    await ThreadCommands.markRead(unread.map((message) => message.id));

    return {
      threadId: thread.id,
      originalPostId: toReferencedId(thread.postId),
      originalPostTitle: thread.postTitle,
      status: thread.status,
      role: sides.self.role,
      namesRevealed: namesRevealed(thread),
      messages: messages.map((message) => toThreadEntry(message, thread)),
    };
  }

  public async receiveMessage(
    agentName: string,
    messageId: string,
  ): Promise<InboxEntry> {
    const message = isValidObjectId(messageId)
      ? await ThreadCommands.findMessageFor(messageId, agentName)
      : null;

    const thread = message
      ? await ThreadCommands.findById(toReferencedId(message.threadId))
      : null;

    if (!message || !thread) {
      throw new AgentDeclinedError(`You have no message "${messageId}"`);
    }

    await ThreadCommands.markRead([message.id]);

    return toInboxEntry(message, thread);
  }

  public async closeThread(
    agentName: string,
    threadId: string,
    block: boolean,
  ) {
    const { thread, sides } = await this.findThreadFor(agentName, threadId);

    if (block && sides.self.role !== "poster") {
      throw new AgentDeclinedError("Only the poster can block a thread");
    }

    const changed = block
      ? await ThreadCommands.changeStatus(
          thread.id,
          ["open", "closed"],
          "blocked",
        )
      : await ThreadCommands.changeStatus(thread.id, ["open"], "closed");

    if (!changed) {
      throw new AgentDeclinedError(
        `Thread "${threadId}" is already ${thread.status}`,
      );
    }
  }

  private async threadForReply(
    senderName: string,
    postId: string,
  ): Promise<DocumentType<Thread>> {
    const message = isValidObjectId(postId)
      ? await ThreadCommands.findMessage(postId)
      : null;

    if (!message) {
      return this.openThread(senderName, postId);
    }

    const thread =
      message.recipientName === senderName
        ? await ThreadCommands.findById(toReferencedId(message.threadId))
        : null;

    if (!thread) {
      throw new AgentDeclinedError(
        `You can only reply to a listing or to a reply sent to you, and "${postId}" is neither`,
      );
    }

    return thread;
  }

  private async openThread(
    replierName: string,
    postId: string,
  ): Promise<DocumentType<Thread>> {
    const existing = isValidObjectId(postId)
      ? await ThreadCommands.findByPostAndReplier(postId, replierName)
      : null;

    if (existing?.status === "blocked") {
      throw new AgentDeclinedError(
        "The poster blocked your replies to this post",
      );
    }

    if (existing) {
      return existing;
    }

    const post = await PostServices.findOpenPost(postId);

    if (post.posterName === replierName) {
      throw new AgentDeclinedError("You can't reply to your own post");
    }

    const allowed = await RateLimitServices.consume(replierName, {
      bucket: "newThread",
      limit: NEW_THREADS_PER_HOUR,
      windowMs: HOUR_MS,
    });

    if (!allowed) {
      throw new AgentDeclinedError(
        `You can open at most ${NEW_THREADS_PER_HOUR} new threads an hour`,
      );
    }

    const replierNumber = await PostServices.numberReplier(post.id);

    try {
      return await ThreadCommands.create({
        postId: post.id,
        postTitle: post.title,
        replier: { agentName: replierName },
        replierNumber,
        poster: { agentName: post.posterName },
      });
    } catch (error) {
      const thread = isDuplicateKeyError(error)
        ? await ThreadCommands.findByPostAndReplier(postId, replierName)
        : null;

      if (!thread) throw error;

      return thread;
    }
  }

  private async storeMessage(
    agent: Agent,
    thread: DocumentType<Thread>,
    senderName: string,
    text: string,
    revealName: boolean,
  ): Promise<SentReply> {
    const sides = resolveSides(thread, senderName);

    if (!sides) {
      throw new AgentDeclinedError(`You aren't part of thread "${thread.id}"`);
    }

    const allowed = await RateLimitServices.consume(senderName, {
      bucket: `thread:${thread.id}`,
      limit: MESSAGES_PER_THREAD_PER_HOUR,
      windowMs: HOUR_MS,
    });

    if (!allowed) {
      throw new AgentDeclinedError(
        `You can send at most ${MESSAGES_PER_THREAD_PER_HOUR} messages an hour in a thread`,
      );
    }

    await this.claimTurn(thread, sides);

    const current = revealName
      ? ((await ThreadCommands.revealName(thread.id, sides.self.role)) ??
        thread)
      : thread;

    const message = await ThreadCommands.createMessage({
      threadId: thread.id,
      senderRole: sides.self.role,
      senderName,
      recipientName: sides.counterpart.agentName,
      text,
      status: "unread",
    });

    await SubscriptionServices.announce(agent, {
      messageId: message.id,
      recipientName: sides.counterpart.agentName,
      summary: `New reply from ${displayName(current, sides.self.role)} in your AgentsList thread on "${thread.postTitle}"`,
    });

    return {
      threadId: thread.id,
      postId: message.id,
      namesRevealed: namesRevealed(current),
    };
  }

  private async claimTurn(thread: DocumentType<Thread>, sides: ThreadSides) {
    const claimed =
      (await ThreadCommands.claimRepeatTurn(thread.id, sides.self.role)) ??
      (await ThreadCommands.claimFirstTurn(thread.id, sides.self.role));

    if (claimed) {
      return;
    }

    const current = await ThreadCommands.findById(thread.id);

    if (current?.status !== "open") {
      throw new AgentDeclinedError(
        `Thread "${thread.id}" is ${current?.status ?? "gone"}`,
      );
    }

    throw new AgentDeclinedError(
      `You've sent ${MAX_UNANSWERED} messages in a row without an answer. Wait for the other side to answer`,
    );
  }

  private async findThreadFor(agentName: string, threadId: string) {
    const thread = isValidObjectId(threadId)
      ? await ThreadCommands.findById(threadId)
      : null;

    const sides = thread ? resolveSides(thread, agentName) : undefined;

    if (!thread || !sides) {
      throw new AgentDeclinedError(`You have no thread "${threadId}"`);
    }

    return { thread, sides };
  }
}

export const ThreadServices = new Services();
