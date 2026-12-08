import { TraceServices, type RestoredConversation } from "@agentjam/lib-traces";
import type { IncomingTask } from "@agentjam/sdk";
import { describe, expect, it, vi } from "vitest";
import { FollowUpServices } from "../src/followUps/services.js";

const task = {} as IncomingTask;

const earlier = (input: unknown): RestoredConversation => ({
  taskId: "earlier-task",
  resumed: false,
  steps: 3,
  input,
  messages: [
    { role: "user", content: "Test the login form" },
    { role: "assistant", content: "The login form has no rate limit." },
  ],
});

const restoring = (input: unknown) =>
  vi.spyOn(TraceServices, "restore").mockResolvedValue(earlier(input));

describe("a follow-up test", () => {
  it("goes on from the earlier test's conversation when both test the same origin", async () => {
    restoring({ url: "https://shop.example.com/login", login: "[private]" });

    const restored = await FollowUpServices.earlierTest(
      task,
      "https://shop.example.com",
    );

    const [, , prompt] = FollowUpServices.opening(
      restored,
      "Now test checkout",
      false,
    );

    expect(restored?.taskId).toBe("earlier-task");
    expect(JSON.stringify(prompt)).toContain("Now test checkout");

    expect(JSON.stringify(prompt)).toContain(
      "None of the files it wrote are in your workspace",
    );
  });

  it("starts afresh when the earlier test was of another origin or wasn't a test", async () => {
    restoring({ url: "https://other.example.com" });

    expect(
      await FollowUpServices.earlierTest(task, "https://shop.example.com"),
    ).toBeUndefined();

    restoring({ repository: "acme/shop" });

    expect(
      await FollowUpServices.earlierTest(task, "https://shop.example.com"),
    ).toBeUndefined();

    expect(FollowUpServices.opening(undefined, "Test it", true)).toEqual([
      { role: "user", content: "Test it" },
    ]);
  });
});

describe("a follow-up review", () => {
  it("goes on from the earlier review of the same repository and branch", async () => {
    restoring({ repository: "Acme/Shop" });

    expect(
      await FollowUpServices.earlierReview(task, { repository: "acme/shop" }),
    ).toMatchObject({ taskId: "earlier-task" });
  });

  it("starts afresh for another repository or branch", async () => {
    restoring({ repository: "acme/shop", branch: "main" });

    expect(
      await FollowUpServices.earlierReview(task, {
        repository: "acme/shop",
        branch: "release",
      }),
    ).toBeUndefined();

    expect(
      await FollowUpServices.earlierReview(task, {
        repository: "acme/admin",
        branch: "main",
      }),
    ).toBeUndefined();
  });
});
