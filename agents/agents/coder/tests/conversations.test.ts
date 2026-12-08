import { useMemoryMongo } from "@agentjam/lib-testing";
import { beforeEach, describe, expect, it } from "vitest";
import { ConversationCommands } from "../src/conversations/commands.js";
import { PullRequestConversationModel } from "../src/conversations/models.js";
import type { OpenedConversation } from "../src/conversations/types.js";
import { database } from "../src/database/models.js";

const OPENED: OpenedConversation = {
  principal: "alice",
  repositoryId: 42,
  pullRequest: 12,
  sessionId: "task-1",
  branch: "agentjam/12345678",
  purpose: "change",
};

useMemoryMongo(database);

beforeEach(async () => {
  await PullRequestConversationModel.deleteMany({});
});

describe("ConversationCommands", () => {
  it("keeps the task that opened a pull request as its opener, whoever records it later", async () => {
    await ConversationCommands.record(OPENED);

    await ConversationCommands.record({
      ...OPENED,
      sessionId: "task-2",
      purpose: "ciFix",
    });

    const found = await ConversationCommands.find(OPENED);

    expect(found).toMatchObject({ sessionId: "task-1", purpose: "change" });
    expect(found?.openedAt).toBeInstanceOf(Date);
    expect(await PullRequestConversationModel.countDocuments()).toBe(1);
  });

  it("keeps each principal's and each repository's pull requests apart", async () => {
    await ConversationCommands.record(OPENED);

    expect(
      await ConversationCommands.find({ ...OPENED, principal: "bob" }),
    ).toBeNull();

    expect(
      await ConversationCommands.find({ ...OPENED, repositoryId: 43 }),
    ).toBeNull();

    expect(
      await ConversationCommands.find({ ...OPENED, pullRequest: 13 }),
    ).toBeNull();
  });

  it("finds the pull request a principal last opened on a repository for a purpose", async () => {
    await ConversationCommands.record({ ...OPENED, purpose: "ciFix" });

    await PullRequestConversationModel.updateOne(
      { pullRequest: 12 },
      { $set: { openedAt: new Date(0) } },
    );

    await ConversationCommands.record({
      ...OPENED,
      pullRequest: 15,
      sessionId: "task-5",
      purpose: "ciFix",
    });

    await ConversationCommands.record({
      ...OPENED,
      pullRequest: 16,
      sessionId: "task-6",
      purpose: "maintenance",
    });

    expect(
      await ConversationCommands.findLatest({ ...OPENED, purpose: "ciFix" }),
    ).toMatchObject({ pullRequest: 15, sessionId: "task-5" });

    expect(
      await ConversationCommands.findLatest({
        ...OPENED,
        purpose: "maintenance",
      }),
    ).toMatchObject({ pullRequest: 16 });

    expect(
      await ConversationCommands.findLatest({
        ...OPENED,
        principal: "bob",
        purpose: "ciFix",
      }),
    ).toBeNull();
  });
});
