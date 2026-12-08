import type { SentryRegion } from "@agentjam/sdk/sentry";
import {
  SENTRY_COUNT_FIELD,
  SENTRY_ERRORS_DATASET,
  SENTRY_PAGE_SIZE,
} from "./constants.js";
import type {
  SentryEvent,
  SentryEventsTable,
  SentryIssue,
  SentryIssueEvent,
  SentryPage,
  SentryProject,
  SentryRelease,
  SentryTimeRange,
} from "./types.js";
import { nextCursor } from "./utils.js";

class Sentry {
  public async getIssue(
    token: string,
    region: SentryRegion,
    organization: string,
    issueId: string,
  ) {
    const { rows } = await this.request<SentryIssue>(
      token,
      region,
      `/api/0/organizations/${organization}/issues/${issueId}/`,
    );

    return rows;
  }

  public async getLatestEvent(
    token: string,
    region: SentryRegion,
    organization: string,
    issueId: string,
  ) {
    const { rows } = await this.request<SentryEvent>(
      token,
      region,
      `/api/0/organizations/${organization}/issues/${issueId}/events/latest/`,
    );

    return rows;
  }

  public listIssueEvents(
    token: string,
    region: SentryRegion,
    organization: string,
    issueId: string,
    cursor: string | undefined,
  ): Promise<SentryPage<SentryIssueEvent[]>> {
    return this.request<SentryIssueEvent[]>(
      token,
      region,
      `/api/0/organizations/${organization}/issues/${issueId}/events/`,
      { per_page: String(SENTRY_PAGE_SIZE), cursor },
    );
  }

  public listReleases(
    token: string,
    region: SentryRegion,
    organization: string,
    projectId: string,
    cursor: string | undefined,
  ): Promise<SentryPage<SentryRelease[]>> {
    return this.request<SentryRelease[]>(
      token,
      region,
      `/api/0/organizations/${organization}/releases/`,
      { project: projectId, per_page: String(SENTRY_PAGE_SIZE), cursor },
    );
  }

  public async getProject(
    token: string,
    region: SentryRegion,
    organization: string,
    project: string,
  ) {
    const { rows } = await this.request<SentryProject>(
      token,
      region,
      `/api/0/projects/${organization}/${project}/`,
    );

    return rows;
  }

  public async countErrors(
    token: string,
    region: SentryRegion,
    organization: string,
    projectId: string,
    { from, to }: SentryTimeRange,
  ) {
    const { rows } = await this.request<SentryEventsTable>(
      token,
      region,
      `/api/0/organizations/${organization}/events/`,
      {
        field: SENTRY_COUNT_FIELD,
        dataset: SENTRY_ERRORS_DATASET,
        project: projectId,
        start: from.toISOString(),
        end: to.toISOString(),
      },
    );

    return rows;
  }

  private async request<T>(
    token: string,
    region: SentryRegion,
    path: string,
    params: Record<string, string | undefined> = {},
  ): Promise<SentryPage<T>> {
    const url = new URL(path, `https://${region}.sentry.io`);

    Object.entries(params).forEach(([name, value]) => {
      if (value !== undefined) {
        url.searchParams.set(name, value);
      }
    });

    const response = await fetch(url, {
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(
        `Sentry answered ${response.status} for ${url.pathname}: ${await response.text()}`,
      );
    }

    return {
      rows: (await response.json()) as T,
      next: nextCursor(response.headers.get("link")),
    };
  }
}

export const SentryCommands = new Sentry();
