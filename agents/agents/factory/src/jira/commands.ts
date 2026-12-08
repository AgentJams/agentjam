import {
  ACCESSIBLE_RESOURCES_PATH,
  ATLASSIAN_API_URL,
  ISSUE_FIELDS,
  SEARCH_PAGE_SIZE,
} from "./constants.js";
import { JiraWatchModel } from "./models.js";
import type {
  AccessibleResource,
  JiraIssue,
  JiraSearchPage,
  JiraTransition,
} from "./types.js";

class Jira {
  public listAccessibleResources(token: string) {
    return this.request<AccessibleResource[]>(
      token,
      "GET",
      ACCESSIBLE_RESOURCES_PATH,
    );
  }

  public searchIssues(
    token: string,
    cloudId: string,
    jql: string,
    nextPageToken?: string,
  ) {
    return this.request<JiraSearchPage>(
      token,
      "POST",
      `${this.siteApi(cloudId, 3)}/search/jql`,
      {
        jql,
        fields: ["summary"],
        expand: "changelog",
        maxResults: SEARCH_PAGE_SIZE,
        ...(nextPageToken === undefined ? {} : { nextPageToken }),
      },
    );
  }

  public getIssue(token: string, cloudId: string, key: string) {
    return this.request<JiraIssue>(
      token,
      "GET",
      `${this.siteApi(cloudId, 2)}/issue/${key}?fields=${ISSUE_FIELDS}`,
    );
  }

  public addComment(token: string, cloudId: string, key: string, body: string) {
    return this.request<unknown>(
      token,
      "POST",
      `${this.siteApi(cloudId, 2)}/issue/${key}/comment`,
      { body },
    );
  }

  public async listTransitions(token: string, cloudId: string, key: string) {
    const { transitions } = await this.request<{
      transitions: JiraTransition[];
    }>(token, "GET", `${this.siteApi(cloudId, 3)}/issue/${key}/transitions`);

    return transitions;
  }

  public transitionIssue(
    token: string,
    cloudId: string,
    key: string,
    transitionId: string,
  ) {
    return this.request<undefined>(
      token,
      "POST",
      `${this.siteApi(cloudId, 3)}/issue/${key}/transitions`,
      { transition: { id: transitionId } },
    );
  }

  private siteApi(cloudId: string, version: 2 | 3) {
    return `/ex/jira/${cloudId}/rest/api/${version}`;
  }

  private async request<T>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = new URL(path, ATLASSIAN_API_URL);

    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      throw new Error(
        `Jira answered ${response.status} for ${method} ${url.pathname}: ${await response.text()}`,
      );
    }

    // WARNING: Jira answers a transition with 204 No Content, which has no JSON to parse.
    return response.status === 204
      ? (undefined as T)
      : ((await response.json()) as T);
  }
}

class JiraWatches {
  public open(scheduleId: string, site: string, since: Date) {
    return JiraWatchModel.findOneAndUpdate(
      { scheduleId },
      { $setOnInsert: { site, since, checkedAt: since } },
      { upsert: true, returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public check(scheduleId: string, checkedAt: Date) {
    return JiraWatchModel.updateOne(
      { scheduleId, checkedAt: { $lt: checkedAt } },
      { $set: { checkedAt } },
    );
  }
}

export const JiraCommands = new Jira();

export const JiraWatchCommands = new JiraWatches();
