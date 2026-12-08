import { AgentDeclinedError } from "@agentjam/sdk";
import {
  GITHUB_API_URL,
  GITHUB_API_VERSION,
  MAX_ARCHIVE_BYTES,
  PULL_REQUEST_FILES_PAGE_SIZE,
} from "./constants.js";
import { MergeScheduleModel } from "./models.js";
import type {
  GitHubDeployment,
  GitHubDeploymentStatus,
  GitHubPullRequest,
  GitHubPullRequestFile,
  GitHubRepository,
} from "./types.js";

class GitHub {
  public getPullRequest(token: string, repository: string, number: number) {
    return this.get<GitHubPullRequest>(
      token,
      `/repos/${repository}/pulls/${number}`,
    );
  }

  public listPullRequestFiles(
    token: string,
    repository: string,
    number: number,
  ) {
    return this.get<GitHubPullRequestFile[]>(
      token,
      `/repos/${repository}/pulls/${number}/files`,
      { per_page: String(PULL_REQUEST_FILES_PAGE_SIZE) },
    );
  }

  public listDeployments(
    token: string,
    repository: string,
    sha: string,
    environment: string,
  ) {
    return this.get<GitHubDeployment[]>(
      token,
      `/repos/${repository}/deployments`,
      { sha, environment },
    );
  }

  public listDeploymentStatuses(
    token: string,
    repository: string,
    deploymentId: number,
  ) {
    return this.get<GitHubDeploymentStatus[]>(
      token,
      `/repos/${repository}/deployments/${deploymentId}/statuses`,
    );
  }

  public getRepository(token: string, repository: string) {
    return this.get<GitHubRepository>(token, `/repos/${repository}`);
  }

  public async downloadArchive(
    token: string,
    repository: string,
    branch: string,
  ): Promise<Uint8Array> {
    const response = await this.request(
      token,
      `/repos/${repository}/tarball/${branch}`,
    );

    const tooLarge = new AgentDeclinedError(
      `${repository} is too large to review: its archive is over ${MAX_ARCHIVE_BYTES / 1024 / 1024} MiB.`,
    );

    if (Number(response.headers.get("content-length")) > MAX_ARCHIVE_BYTES) {
      throw tooLarge;
    }

    const archive = new Uint8Array(await response.arrayBuffer());

    if (archive.byteLength > MAX_ARCHIVE_BYTES) {
      throw tooLarge;
    }

    return archive;
  }

  private async get<T>(
    token: string,
    path: string,
    query: Record<string, string> = {},
  ): Promise<T> {
    const response = await this.request(token, path, query);

    return (await response.json()) as T;
  }

  private async request(
    token: string,
    path: string,
    query: Record<string, string> = {},
  ) {
    const url = new URL(path, GITHUB_API_URL);

    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }

    const response = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": GITHUB_API_VERSION,
      },
    });

    if (!response.ok) {
      throw new Error(
        `GitHub answered ${response.status} for ${url.pathname}: ${await response.text()}`,
      );
    }

    return response;
  }
}

class MergeSchedules {
  public findBySchedule(scheduleId: string) {
    return MergeScheduleModel.findOne({ scheduleId }).lean();
  }

  public save(scheduleId: string, deploymentEnvironment: string) {
    return MergeScheduleModel.updateOne(
      { scheduleId },
      { $set: { deploymentEnvironment } },
      { upsert: true },
    );
  }

  public remove(scheduleId: string) {
    return MergeScheduleModel.deleteOne({ scheduleId });
  }
}

export const GitHubCommands = new GitHub();

export const MergeScheduleCommands = new MergeSchedules();
