import { DIRECTOR_NAME, followUpSession } from "@agentjam/lib-harness";
import { TraceServices, type RestoredConversation } from "@agentjam/lib-traces";
import type { IncomingTask } from "@agentjam/sdk";
import type { ModelMessage } from "ai";
import { readScope } from "../scope/utils.js";
import { TraceCommands } from "../traces/commands.js";
import type { WhiteBoxRequest } from "../whitebox/types.js";
import { earlierReviewSchema, earlierTestSchema } from "./types.js";

class Services {
  public async earlierTest(task: IncomingTask, origin: string) {
    const restored = await this.restored(task);
    const earlier = earlierTestSchema.safeParse(restored?.input);

    // INVARIANT: a test goes on from an earlier one's conversation only when both were held to the
    // same origin, so nothing the earlier test learned of one website steers a test of another.
    return earlier.success &&
      readScope(earlier.data.url).scope?.origin === origin
      ? restored
      : undefined;
  }

  public async earlierReview(
    task: IncomingTask,
    { repository, branch }: Pick<WhiteBoxRequest, "repository" | "branch">,
  ) {
    const restored = await this.restored(task);
    const earlier = earlierReviewSchema.safeParse(restored?.input);

    return earlier.success &&
      earlier.data.repository.toLowerCase() === repository.toLowerCase() &&
      earlier.data.branch === branch
      ? restored
      : undefined;
  }

  public opening(
    restored: RestoredConversation | undefined,
    prompt: string,
    filesKept: boolean,
  ): ModelMessage[] {
    return restored === undefined
      ? [{ role: "user", content: prompt }]
      : followUpSession(restored, prompt, { filesKept });
  }

  private restored(task: IncomingTask) {
    return TraceServices.restore(TraceCommands, task, DIRECTOR_NAME);
  }
}

export const FollowUpServices = new Services();
