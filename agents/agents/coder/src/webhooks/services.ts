import type { EventSource, SourceEvent } from "@agentjam/sdk";
import { githubWebhooks } from "@agentjam/sdk/github";
import { REVIEW_QUIET_MS } from "../reviews/constants.js";
import { ReviewWatchServices } from "../reviews/services.js";
import { labeledIssueEventKey } from "../triggers/utils.js";
import { REVIEW_ACTIVITY_EVENTS } from "./constants.js";
import { webhookEventSchema } from "./types.js";

class Services {
  public source(secret: string): EventSource {
    const github = githubWebhooks({ secret });

    return {
      receive: async (request) => {
        const delivery = await github.receive(request);

        const events = await Promise.all(
          delivery.events.map((event) => this.route(event)),
        );

        return { ...delivery, events };
      },
    };
  }

  private async route(event: SourceEvent): Promise<SourceEvent> {
    if (event.type !== "event") {
      return event;
    }

    const parsed = webhookEventSchema.safeParse(event.event.data);

    if (!parsed.success) {
      return event;
    }

    const { event: name, action, repositoryId, payload } = parsed.data;
    const pullRequest = payload.pull_request?.number;

    if (pullRequest !== undefined && REVIEW_ACTIVITY_EVENTS.has(name)) {
      await ReviewWatchServices.recordActivity(
        repositoryId,
        pullRequest,
        REVIEW_QUIET_MS,
      );
    }

    if (
      pullRequest !== undefined &&
      name === "pull_request" &&
      action === "closed"
    ) {
      await ReviewWatchServices.recordActivity(repositoryId, pullRequest, 0);
    }

    if (name === "issues" && action === "labeled" && payload.label) {
      return {
        ...event,
        eventKeys: [
          ...event.eventKeys,
          labeledIssueEventKey(repositoryId, payload.label.name),
        ],
      };
    }

    return event;
  }
}

export const WebhookServices = new Services();
