import { describe, expect, it, vi } from "vitest";
import type { TaskEnding } from "../src/index.js";
import {
  AgentDeclinedError,
  defineSkill,
  TaskFailedError,
  TaskRejectedError,
} from "../src/index.js";
import { serve } from "./helpers.js";

const expired = new AgentDeclinedError("The offer expired");

const confirmOffer = (): void => {
  throw expired;
};

const book = defineSkill({
  name: "book",
  description: "Books a flight",
  consider: () => {
    confirmOffer();
    return { accepted: true };
  },
  perform: () => "booked",
});

describe("AgentDeclinedError", () => {
  it("rejects a proposal when consider throws it", async () => {
    const alice = await serve({ name: "agent", skills: [book] });

    const proposal = alice.propose("agent", "Book it", { skill: "book" });

    await expect(proposal).rejects.toThrow(TaskRejectedError);
    await expect(proposal).rejects.toMatchObject({
      reason: "The offer expired",
    });
  });

  it("rejects a proposal when onProposal throws it", async () => {
    const alice = await serve({
      name: "agent",
      onProposal: () => {
        confirmOffer();
        return undefined;
      },
      onTask: () => "booked",
    });

    await expect(alice.propose("agent", "Book it")).rejects.toMatchObject({
      reason: "The offer expired",
    });
  });

  it("fails a task with its reason when perform throws it, without reaching onError", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const endings: TaskEnding[] = [];
    const alice = await serve({
      name: "agent",
      skills: [
        defineSkill({
          name: "book",
          description: "Books a flight",
          perform: () => {
            confirmOffer();
            return "booked";
          },
        }),
      ],
      onError,
      onTaskEnded: (_task, _context, ending) => void endings.push(ending),
    });

    const task = await alice.propose("agent", "Book it", { skill: "book" });

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError("The offer expired"),
    );
    await vi.waitFor(() => expect(endings).toHaveLength(1));

    expect(endings).toEqual([{ status: "failed", error: expired }]);
    expect(onError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();

    consoleError.mockRestore();
  });

  it("replies with its reason when onMessage throws it", async () => {
    const alice = await serve({
      name: "agent",
      onMessage: () => {
        confirmOffer();
        return "confirmed";
      },
    });

    const reply = await alice.send("agent", "Is the offer still open?");

    expect(reply.text).toBe("The offer expired");
  });

  it("is an ordinary error anywhere else", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    const alice = await serve({
      name: "agent",
      onTask: () => "booked",
      onTaskEnded: () => confirmOffer(),
      onError,
    });

    const task = await alice.propose("agent", "Book it");
    await task.result();

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expired));
  });
});
