import type { JsonObject, Trigger } from "@agentjam/sdk";
import {
  sentryTriggers,
  type SentryErrorData,
  type SentryRegion,
} from "@agentjam/sdk/sentry";
import { sentryOAuth } from "../connections/constants.js";
import type { ReportedError } from "../errors/types.js";
import type {
  Deploy,
  DeploySource,
  ErrorEventPull,
  ErrorEventSource,
} from "../investigation/types.js";
import { WatermarkCommands } from "../watermarks/commands.js";
import { SentryCommands } from "./commands.js";
import {
  MAX_EVENT_PAGES,
  MAX_RELEASE_PAGES,
  SENTRY_COUNT_FIELD,
} from "./constants.js";
import type {
  SentryIssueReference,
  SentryProjectReference,
  SentryProjectSources,
  SentryRelease,
} from "./types.js";
import { renderStackTrace, toDeploy, toErrorEvent } from "./utils.js";

class Services {
  private readonly triggers = sentryTriggers(sentryOAuth, {
    watermarks: WatermarkCommands,
  });

  public newErrorTrigger(): Trigger<JsonObject, SentryErrorData> {
    return this.triggers.error_reported;
  }

  public async loadError(
    token: string,
    { region, organization, issueId }: SentryIssueReference,
  ): Promise<ReportedError> {
    const [issue, event] = await Promise.all([
      SentryCommands.getIssue(token, region, organization, issueId),
      SentryCommands.getLatestEvent(token, region, organization, issueId),
    ]);

    return {
      source: "error",
      key: `sentry:${organization}/${issue.id}`,
      url: issue.permalink,
      title: issue.title,
      details: [
        `Sentry issue ${issue.shortId}, level ${issue.level}, seen ${issue.count} times`,
        ...(issue.culprit ? [`Culprit: ${issue.culprit}`] : []),
      ],
      stackTrace: renderStackTrace(event),
    };
  }

  public evidenceSources(
    token: string,
    reference: SentryIssueReference,
  ): { errorEvents: ErrorEventSource; deploys: DeploySource } {
    // INVARIANT: the token stays on the host, in these closures, and only what they fetch is written
    // into the sandbox.
    return {
      errorEvents: {
        listEvents: (signal) => this.listEvents(token, reference, signal),
      },
      deploys: {
        listDeploys: (since) => this.listDeploys(token, reference, since),
      },
    };
  }

  /**
   * Builds what a deploy watch reads a Sentry project through: its releases as deploys, and how
   * many error events it recorded in a time range.
   *
   * INVARIANT: the token stays on the host, in these closures.
   *
   * @param token The requester's Sentry access token, with the `project:read` and `org:read` scopes.
   * @param reference The project's region, organization and slug.
   * @return The project's deploys and its error count.
   */
  public async projectSources(
    token: string,
    { region, organization, project }: SentryProjectReference,
  ): Promise<SentryProjectSources> {
    const { id } = await SentryCommands.getProject(
      token,
      region,
      organization,
      project,
    );

    return {
      deploys: {
        listDeploys: (since) =>
          this.listProjectDeploys(token, region, organization, id, since),
      },
      countErrors: async (range) => {
        const { data } = await SentryCommands.countErrors(
          token,
          region,
          organization,
          id,
          range,
        );

        const count = Number(data[0]?.[SENTRY_COUNT_FIELD]);

        if (!Number.isFinite(count)) {
          throw new Error("Sentry's events query returned no count");
        }

        return count;
      },
    };
  }

  private async listEvents(
    token: string,
    { region, organization, issueId }: SentryIssueReference,
    signal: AbortSignal,
  ): Promise<ErrorEventPull> {
    const events = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      signal.throwIfAborted();

      const { rows, next } = await SentryCommands.listIssueEvents(
        token,
        region,
        organization,
        issueId,
        cursor,
      );

      events.push(...rows.map(toErrorEvent));
      cursor = next;

      if (cursor === undefined) {
        return { events, complete: true };
      }
    }

    return { events, complete: false };
  }

  private async listDeploys(
    token: string,
    { region, organization, issueId }: SentryIssueReference,
    since: Date,
  ): Promise<Deploy[]> {
    const { project } = await SentryCommands.getIssue(
      token,
      region,
      organization,
      issueId,
    );

    if (project === undefined) {
      throw new Error("Sentry didn't say which project the issue is in");
    }

    return this.listProjectDeploys(
      token,
      region,
      organization,
      project.id,
      since,
    );
  }

  private async listProjectDeploys(
    token: string,
    region: SentryRegion,
    organization: string,
    projectId: string,
    since: Date,
  ): Promise<Deploy[]> {
    const releases: SentryRelease[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_RELEASE_PAGES; page++) {
      const { rows, next } = await SentryCommands.listReleases(
        token,
        region,
        organization,
        projectId,
        cursor,
      );

      releases.push(...rows);
      cursor = next;

      // INVARIANT: releases come newest first, so a page that ends before `since` is the last one needed.
      const oldest = rows.at(-1);

      if (
        cursor === undefined ||
        oldest === undefined ||
        new Date(oldest.dateCreated) < since
      ) {
        break;
      }
    }

    return releases
      .map(toDeploy)
      .filter(({ deployedAt }) => deployedAt >= since);
  }
}

export const SentryServices = new Services();
