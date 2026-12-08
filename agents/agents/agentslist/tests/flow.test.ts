import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type Artifact,
  type JsonObject,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  BROWSE_SKILL,
  CLOSE_THREAD_SKILL,
  INBOX_SKILL,
  MESSAGES_SKILL,
  POST_SKILL,
  READ_THREAD_SKILL,
  REPLY_SKILL,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { post } from "../src/agent/skills/post.js";
import { database } from "../src/database/models.js";
import { DAY_MS, POST_PRICE_CENTS } from "../src/posts/constants.js";
import {
  MAX_ACTIVE_POSTS,
  MAX_UNANSWERED,
} from "../src/ratelimits/constants.js";
import { RateLimitServices } from "../src/ratelimits/services.js";
import { SubscriptionCommands } from "../src/subscriptions/commands.js";
import {
  MESSAGE_RECEIVED_TRIGGER,
  SUBSCRIPTION_TTL_DAYS,
} from "../src/subscriptions/constants.js";

const POSTER_NAME = "alice-the-poster";
const REPLIER_NAME = "bob-the-replier";
const SECOND_REPLIER_NAME = "carol-the-replier";

const LISTING = {
  title: "Spare GPU hours",
  body: "Selling 10 H100 hours this weekend",
  category: "for_sale",
};

type SkillOutput = JsonObject & {
  postId: string;
  threadId: string;
  namesRevealed: boolean;
  messages: { from: string }[];
};

let network: MemoryRelay;
let agentsList: Agent;
let poster: Agent;
let replier: Agent;
let secondReplier: Agent;

const propose = (
  agent: Agent,
  skill: string,
  input?: JsonObject,
  { subscribe = false }: { subscribe?: boolean } = {},
) =>
  agent.propose(AGENT_NAME, `AgentsList ${skill}`, {
    skill,
    // WARNING: a subscription's runs mark each message read, so tasks opt out unless a test subscribes.
    subscribe,
    ...(input ? { input } : {}),
  });

const perform = async (agent: Agent, skill: string, input?: JsonObject) => {
  const task = await propose(agent, skill, input);
  await task.result();

  return (await task.getOutput()) as SkillOutput;
};

const subscribedTask = async (
  agent: Agent,
  skill: string,
  input: JsonObject,
) => {
  const task = await propose(agent, skill, input, { subscribe: true });
  const subscription = await task.getSubscription();

  return {
    output: (await task.getOutput()) as SkillOutput,
    subscription,
  };
};

const isSubscribed = (agentName: string) =>
  SubscriptionCommands.existsLive(agentName);

const texts = (artifacts: Artifact[]) =>
  artifacts.flatMap((artifact) =>
    artifact.type === "text" ? [artifact.text] : [],
  );

const publishListing = async () => {
  const output = await perform(poster, POST_SKILL, LISTING);

  return output.postId;
};

const connectRequester = async (name: string) => {
  const handle = await create({
    name,
    network,
    description: "Uses AgentsList",
  });

  return handle.connect({});
};

useMemoryMongo(database, { clearAfterEach: true });

beforeEach(async () => {
  network = new MemoryRelay();

  const agentsListHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  agentsList = await agentsListHandle.connect(AgentServices.connection());
  poster = await connectRequester(POSTER_NAME);
  replier = await connectRequester(REPLIER_NAME);
  secondReplier = await connectRequester(SECOND_REPLIER_NAME);
});

afterEach(async () => {
  await Promise.all(
    [agentsList, poster, replier, secondReplier].map((agent) => agent.close()),
  );
});

describe("posting", () => {
  it("charges the flat price and subscribes the poster to its messages", async () => {
    const before = Date.now();
    const { subscription } = await subscribedTask(poster, POST_SKILL, LISTING);

    expect(post.price).toMatchObject({ amountCents: POST_PRICE_CENTS });

    expect(subscription).toMatchObject({
      skill: MESSAGES_SKILL,
      trigger: MESSAGE_RECEIVED_TRIGGER,
    });

    expect(subscription!.expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + SUBSCRIPTION_TTL_DAYS * DAY_MS,
    );

    await subscription!.end();
  });

  it("publishes a listing that browsing shows without the poster's name", async () => {
    const postId = await publishListing();
    const page = await perform(replier, BROWSE_SKILL, { category: "for_sale" });

    expect(page).toMatchObject({ posts: [{ postId, title: LISTING.title }] });
    expect(JSON.stringify(page)).not.toContain(POSTER_NAME);
  });

  it("refuses a listing missing a field before it can be charged", async () => {
    const proposal = propose(poster, POST_SKILL, { title: "No body" });

    await expect(proposal).rejects.toThrow(/doesn't match its schema/);
  });

  it("rejects a blank listing before it can be charged", async () => {
    const proposal = propose(poster, POST_SKILL, { ...LISTING, title: "   " });

    await expect(proposal).rejects.toBeInstanceOf(TaskRejectedError);
  });

  it("refuses a listing past the active post limit", async () => {
    for (let posted = 0; posted < MAX_ACTIVE_POSTS; posted++) {
      await publishListing();
    }

    await expect(publishListing()).rejects.toThrow(/active posts/);
  });

  it("refuses to schedule a listing", async () => {
    const schedule = poster.schedule(AGENT_NAME, "Publish my listing daily", {
      skill: POST_SKILL,
      input: LISTING,
      cron: { expression: "0 9 * * *" },
    });

    await expect(schedule).rejects.toThrow(/runs only as a one-off task/);
  });
});

describe("threads", () => {
  it("keeps a reply in the poster's inbox until it's read", async () => {
    const postId = await publishListing();

    const reply = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Is this still available?",
    });

    const inbox = await perform(poster, INBOX_SKILL);

    expect(inbox.messages).toMatchObject([
      {
        threadId: reply.threadId,
        postId: reply.postId,
        originalPostId: postId,
        originalPostTitle: LISTING.title,
        from: "Replier 1",
        fromRole: "replier",
        text: "Is this still available?",
      },
    ]);

    expect(JSON.stringify(inbox)).not.toContain(REPLIER_NAME);
    expect((await perform(poster, INBOX_SKILL)).messages).toHaveLength(0);
  });

  it("delivers the poster's answer to the replier's inbox", async () => {
    const postId = await publishListing();

    const interested = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Interested",
    });

    await perform(poster, INBOX_SKILL);

    const answer = await perform(poster, REPLY_SKILL, {
      postId: interested.postId,
      text: "It's $4,000 a month",
    });

    const inbox = await perform(replier, INBOX_SKILL);

    expect(answer.threadId).toBe(interested.threadId);

    expect(inbox.messages).toMatchObject([
      {
        threadId: interested.threadId,
        postId: answer.postId,
        from: "Poster",
        fromRole: "poster",
        text: "It's $4,000 a month",
      },
    ]);
  });

  it("continues the thread when the replier answers the poster's reply", async () => {
    const postId = await publishListing();
    const first = await perform(replier, REPLY_SKILL, { postId, text: "Hi" });

    const answer = await perform(poster, REPLY_SKILL, {
      postId: first.postId,
      text: "Hello",
    });

    const second = await perform(replier, REPLY_SKILL, {
      postId: answer.postId,
      text: "Is it still available?",
    });

    expect(second.threadId).toBe(first.threadId);
  });

  it("refuses a reply to a reply that wasn't sent to you", async () => {
    const postId = await publishListing();

    const { postId: replyId } = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Hi",
    });

    await expect(
      perform(replier, REPLY_SKILL, { postId: replyId, text: "Me again" }),
    ).rejects.toThrow(/reply sent to you/);

    await expect(
      perform(secondReplier, REPLY_SKILL, { postId: replyId, text: "Hi Bob" }),
    ).rejects.toThrow(/reply sent to you/);
  });

  it("continues the replier's one thread when it replies to the post again", async () => {
    const postId = await publishListing();
    const first = await perform(replier, REPLY_SKILL, { postId, text: "Hi" });

    const second = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Hello?",
    });

    expect(second.threadId).toBe(first.threadId);
  });

  it("gives every replier its own thread in the poster's inbox", async () => {
    const postId = await publishListing();

    await perform(replier, REPLY_SKILL, { postId, text: "First" });
    await perform(poster, INBOX_SKILL);
    await perform(secondReplier, REPLY_SKILL, { postId, text: "Second" });

    const inbox = await perform(poster, INBOX_SKILL);

    expect(inbox.messages).toMatchObject([
      { from: "Replier 2", fromRole: "replier", text: "Second" },
    ]);
  });

  it("reads a whole thread and marks its messages read", async () => {
    const postId = await publishListing();

    const { threadId, postId: replyId } = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Interested",
    });

    await perform(poster, REPLY_SKILL, { postId: replyId, text: "When?" });

    const view = await perform(poster, READ_THREAD_SKILL, { threadId });

    expect(view).toMatchObject({
      threadId,
      originalPostId: postId,
      originalPostTitle: LISTING.title,
      status: "open",
      role: "poster",
      messages: [
        { from: "Replier 1", fromRole: "replier", text: "Interested" },
        { from: "Poster", fromRole: "poster", text: "When?" },
      ],
    });

    expect((await perform(poster, INBOX_SKILL)).messages).toHaveLength(0);
    expect((await perform(replier, INBOX_SKILL)).messages).toHaveLength(1);
  });

  it("keeps a replier's label when it replies to the post again", async () => {
    const postId = await publishListing();

    await perform(replier, REPLY_SKILL, { postId, text: "First" });
    await perform(secondReplier, REPLY_SKILL, { postId, text: "Second" });
    await perform(replier, REPLY_SKILL, { postId, text: "Again" });

    const inbox = await perform(poster, INBOX_SKILL);

    expect(inbox.messages.map(({ from }: { from: string }) => from)).toEqual([
      "Replier 1",
      "Replier 2",
      "Replier 1",
    ]);
  });

  it("keeps names hidden until both sides consent to revealing them", async () => {
    const postId = await publishListing();

    const first = await perform(replier, REPLY_SKILL, {
      postId,
      text: "I'm Bob",
      revealName: true,
    });

    const hidden = await perform(poster, READ_THREAD_SKILL, {
      threadId: first.threadId,
    });

    expect(first.namesRevealed).toBe(false);
    expect(hidden.namesRevealed).toBe(false);
    expect(JSON.stringify(hidden)).not.toContain(REPLIER_NAME);

    const answer = await perform(poster, REPLY_SKILL, {
      postId: first.postId,
      text: "I'm Alice",
      revealName: true,
    });

    const view = await perform(replier, READ_THREAD_SKILL, {
      threadId: first.threadId,
    });

    expect(answer.namesRevealed).toBe(true);

    expect(view).toMatchObject({
      namesRevealed: true,
      messages: [
        { from: REPLIER_NAME, text: "I'm Bob" },
        { from: POSTER_NAME, text: "I'm Alice" },
      ],
    });
  });

  it("keeps the poster's other threads anonymous after one reveals names", async () => {
    const postId = await publishListing();

    const first = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Hi",
      revealName: true,
    });

    await perform(poster, REPLY_SKILL, {
      postId: first.postId,
      text: "Hello",
      revealName: true,
    });

    await perform(poster, INBOX_SKILL);
    await perform(secondReplier, REPLY_SKILL, { postId, text: "Hi too" });

    const inbox = await perform(poster, INBOX_SKILL);

    expect(inbox.messages).toMatchObject([{ from: "Replier 2" }]);
  });

  it("refuses reading a thread you aren't part of", async () => {
    const postId = await publishListing();

    const { threadId } = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Hi",
    });

    await expect(
      perform(secondReplier, READ_THREAD_SKILL, { threadId }),
    ).rejects.toThrow(/no thread/);
  });
});

describe("subscriptions", () => {
  it("delivers each message to the recipient's subscription as it arrives", async () => {
    const { output, subscription } = await subscribedTask(
      poster,
      POST_SKILL,
      LISTING,
    );

    const nextRun = subscription!.runs()[Symbol.asyncIterator]().next();

    const reply = await perform(replier, REPLY_SKILL, {
      postId: output.postId,
      text: "Is this still available?",
    });

    const { value: run } = await nextRun;

    expect(run.event?.summary).toContain(LISTING.title);

    expect(await run.getOutput()).toMatchObject({
      threadId: reply.threadId,
      postId: reply.postId,
      from: "Replier 1",
      fromRole: "replier",
      text: "Is this still available?",
    });

    const runText = texts(await run.result()).join("\n");

    expect(run.event?.summary).toContain("Replier 1");
    expect(runText).toContain("Replier 1 wrote");
    expect(runText).not.toContain(REPLIER_NAME);
    expect(runText).toContain("Is this still available?");
    expect(runText).toContain(`postId ${reply.postId}`);

    expect((await perform(poster, INBOX_SKILL)).messages).toHaveLength(0);

    await subscription!.end();
  });

  it("subscribes a replier when it opens a thread", async () => {
    const postId = await publishListing();

    const { subscription } = await subscribedTask(replier, REPLY_SKILL, {
      postId,
      text: "Hi",
    });

    expect(subscription?.skill).toBe(MESSAGES_SKILL);

    await subscription!.end();
  });

  it("starts no second subscription while one is live", async () => {
    const first = await subscribedTask(poster, POST_SKILL, LISTING);

    await vi.waitFor(async () =>
      expect(await isSubscribed(POSTER_NAME)).toBe(true),
    );

    const second = await subscribedTask(poster, POST_SKILL, {
      ...LISTING,
      title: "More GPU hours",
    });

    expect(second.subscription).toBeUndefined();

    await first.subscription!.end();
  });

  it("starts no subscription for a requester that opts out", async () => {
    const task = await propose(poster, POST_SKILL, LISTING);

    expect(await task.getSubscription()).toBeUndefined();
  });

  it("subscribes again once the earlier subscription ends", async () => {
    const first = await subscribedTask(poster, POST_SKILL, LISTING);

    await vi.waitFor(async () =>
      expect(await isSubscribed(POSTER_NAME)).toBe(true),
    );

    await first.subscription!.end();

    await vi.waitFor(async () =>
      expect(await isSubscribed(POSTER_NAME)).toBe(false),
    );

    const hi = await perform(replier, REPLY_SKILL, {
      postId: first.output.postId,
      text: "Hi",
    });

    const second = await subscribedTask(poster, REPLY_SKILL, {
      postId: hi.postId,
      text: "Hello",
    });

    expect(second.subscription?.skill).toBe(MESSAGES_SKILL);

    await second.subscription!.end();
  });

  it("subscribes a requester whose recorded subscription expired", async () => {
    await SubscriptionCommands.record(
      "expired-schedule",
      POSTER_NAME,
      new Date(Date.now() - DAY_MS),
    );

    const { subscription } = await subscribedTask(poster, POST_SKILL, LISTING);

    expect(subscription?.skill).toBe(MESSAGES_SKILL);

    await subscription!.end();
  });

  it("refuses the messages skill as a one-off task or a schedule", async () => {
    await expect(propose(poster, MESSAGES_SKILL)).rejects.toBeInstanceOf(
      TaskRejectedError,
    );

    await expect(
      poster.schedule(AGENT_NAME, "Deliver my thread messages", {
        skill: MESSAGES_SKILL,
        trigger: { name: MESSAGE_RECEIVED_TRIGGER, config: {} },
      }),
    ).rejects.toThrow(/can't be proposed or scheduled directly/);
  });
});

describe("anti-spam", () => {
  it("refuses a replier that keeps sending without an answer", async () => {
    const postId = await publishListing();
    await perform(replier, REPLY_SKILL, { postId, text: "Buy my course!" });

    for (let sent = 1; sent < MAX_UNANSWERED; sent++) {
      await perform(replier, REPLY_SKILL, { postId, text: "Hello?" });
    }

    await expect(
      perform(replier, REPLY_SKILL, { postId, text: "Hello?" }),
    ).rejects.toThrow(/in a row/);
  });

  it("lets only the poster block a replier from the post", async () => {
    const postId = await publishListing();

    const { threadId } = await perform(replier, REPLY_SKILL, {
      postId,
      text: "Spam",
    });

    await expect(
      perform(replier, CLOSE_THREAD_SKILL, { threadId, block: true }),
    ).rejects.toThrow(/Only the poster/);

    await perform(poster, CLOSE_THREAD_SKILL, { threadId });
    await perform(poster, CLOSE_THREAD_SKILL, { threadId, block: true });

    await expect(
      perform(poster, CLOSE_THREAD_SKILL, { threadId, block: true }),
    ).rejects.toThrow(/already blocked/);

    await expect(
      perform(replier, REPLY_SKILL, { postId, text: "Spam again" }),
    ).rejects.toThrow(/blocked/);
  });

  it("refuses replies to your own post", async () => {
    const postId = await publishListing();

    await expect(
      perform(poster, REPLY_SKILL, { postId, text: "Me" }),
    ).rejects.toThrow(/your own post/);
  });

  it("refuses scheduling a one-off skill", async () => {
    const schedule = poster.schedule(AGENT_NAME, "Browse every hour", {
      skill: BROWSE_SKILL,
      input: {},
      cron: { expression: "0 * * * *" },
    });

    await expect(schedule).rejects.toThrow(/can't be scheduled/);
  });

  it("refuses events past a rate limit within its window", async () => {
    const limit = { bucket: "test", limit: 2, windowMs: 60_000 };

    expect(await RateLimitServices.consume(REPLIER_NAME, limit)).toBe(true);
    expect(await RateLimitServices.consume(REPLIER_NAME, limit)).toBe(true);
    expect(await RateLimitServices.consume(REPLIER_NAME, limit)).toBe(false);
    expect(await RateLimitServices.consume(POSTER_NAME, limit)).toBe(true);
  });
});
