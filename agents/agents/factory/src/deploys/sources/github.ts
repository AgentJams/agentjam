import { GitHubCommands } from "../../github/commands.js";
import type { GitHubDeployment } from "../../github/types.js";
import type { Deploy, DeploySource } from "../../investigation/types.js";
import {
  DEPLOYMENT_LEAD_MS,
  GITHUB_DEPLOYMENT_SUCCESS,
  SHORT_SHA_CHARS,
} from "../constants.js";
import type { GitHubDeployRecords } from "../types.js";

/**
 * Reads a repository's deploys from GitHub: its deployments that succeeded, each at the time a
 * status first reported success, or, for a repository that records no deployments, its published
 * releases.
 */
export class GitHubDeploySource implements DeploySource {
  public constructor(
    private readonly token: string,
    private readonly repository: string,
    private readonly environment: string | undefined,
  ) {}

  public async recordsDeploys() {
    const { deployments, releases } = await this.read();

    return deployments.length > 0 || releases.length > 0;
  }

  public async listDeploys(since: Date): Promise<Deploy[]> {
    const { deployments, releases } = await this.read();

    // INVARIANT: a repository that records deployments publishes releases for other reasons, such
    // as a changelog, so its releases aren't counted as deploys a second time.
    return deployments.length > 0
      ? this.succeeded(
          deployments.filter(
            ({ created_at }) =>
              new Date(created_at).getTime() >=
              since.getTime() - DEPLOYMENT_LEAD_MS,
          ),
          since,
        )
      : releases.flatMap(({ tag_name, html_url, published_at }) =>
          published_at !== null && new Date(published_at) >= since
            ? [
                {
                  version: tag_name,
                  deployedAt: new Date(published_at),
                  url: html_url,
                  source: "github" as const,
                },
              ]
            : [],
        );
  }

  private async read(): Promise<GitHubDeployRecords> {
    const deployments = await GitHubCommands.listDeployments(
      this.token,
      this.repository,
      this.environment,
    );

    if (deployments.length > 0) {
      return { deployments, releases: [] };
    }

    const releases = await GitHubCommands.listReleases(
      this.token,
      this.repository,
    );

    return {
      deployments,
      releases: releases.filter(({ published_at }) => published_at !== null),
    };
  }

  private async succeeded(
    deployments: GitHubDeployment[],
    since: Date,
  ): Promise<Deploy[]> {
    const deploys = await Promise.all(
      deployments.map(async ({ id, ref, sha, environment }) => {
        const statuses = await GitHubCommands.listDeploymentStatuses(
          this.token,
          this.repository,
          id,
        );

        // WARNING: a deployment is created before it runs and can fail, and one that succeeded turns
        // `inactive` once a later deployment replaces it, so its latest status doesn't say whether it
        // was deployed. GitHub's reference promises no order for the statuses either. The deploy is
        // therefore the earliest status that reports success, wherever it is in the list.
        const [deployedAt] = statuses
          .filter(({ state }) => state === GITHUB_DEPLOYMENT_SUCCESS)
          .map(({ created_at }) => new Date(created_at))
          .toSorted((a, b) => a.getTime() - b.getTime());

        return deployedAt === undefined || deployedAt < since
          ? []
          : [
              {
                version: ref || sha.slice(0, SHORT_SHA_CHARS),
                deployedAt,
                environment,
                url: `https://github.com/${this.repository}/deployments`,
                source: "github" as const,
              },
            ];
      }),
    );

    return deploys.flat();
  }
}
