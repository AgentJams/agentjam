import { errorMessage } from "@agentjam/lib-errors";
import type { Agent, IncomingTask, LabeledContent } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { AlertServices } from "../alerts/services.js";
import { githubOAuth, sentryOAuth } from "../connections/constants.js";
import { ErrorServices } from "../errors/services.js";
import type { ReportedError } from "../errors/types.js";
import type { Deploy } from "../investigation/types.js";
import { LogServices } from "../logs/services.js";
import { pullLogs } from "../logs/utils.js";
import { SentryServices } from "../sentry/services.js";
import { WatermarkCommands } from "../watermarks/commands.js";
import {
  DEFAULT_ERROR_QUERIES,
  FIRST_RUN_LOOKBACK_MS,
  MAX_COUNT_LOG_PAGES,
  MAX_JUDGED_DEPLOYS,
  MINUTE_MS,
  UNCOUNTED_RETRY_MS,
} from "./constants.js";
import { GitHubDeploySource } from "./sources/github.js";
import type {
  DatadogDeployWatchInput,
  DeployWatch,
  DeployWatchInput,
  ErrorCounter,
  GitHubDeployWatchInput,
  JudgedDeploy,
  SentryDeployWatchInput,
} from "./types.js";
import {
  deploysMarkdown,
  deploysReport,
  describeDeploy,
  isRegression,
  shownCount,
} from "./utils.js";

class Services {
  /**
   * Watches a repository's GitHub deployments, or its releases when it records no deployments,
   * counting errors in the logs the input chose.
   *
   * Precondition: the task's skill connects GitHub.
   *
   * @param model The model that investigates a regression's evidence.
   * @param task A run of Watch Deploys.
   * @param agent The connected factory agent, which proposes the coder and log search tasks.
   * @param input The repository, the logs, and when a deploy counts as a regression.
   * @return `deploys.md`, and a regression's `investigation.md` and `pull-request.md`.
   */
  public async watchGitHub(
    model: LanguageModel,
    task: IncomingTask,
    agent: Agent,
    input: GitHubDeployWatchInput,
  ): Promise<LabeledContent[]> {
    const { repository, environment, logs, errorQuery } = input;

    const deploys = new GitHubDeploySource(
      await task.credentials(githubOAuth),
      repository,
      environment,
    );

    const watch: DeployWatch = {
      name: "github",
      deploysFrom:
        "the repository's GitHub deployments, or its releases when it records none",
      deploys,
      countErrors:
        this.logCounter(task, agent, input) ??
        "No logs were chosen, so there is nothing to count errors from. Choose the service's logs with the " +
          'schedule\'s "logs" input.',
      errorsFrom:
        logs === undefined
          ? "nothing"
          : `${logs.provider} logs matching "${errorQuery ?? DEFAULT_ERROR_QUERIES[logs.provider]}"`,
      evidence: { deploys: { github: deploys } },
    };

    if (!(await deploys.recordsDeploys())) {
      return [
        deploysReport(
          deploysMarkdown(
            repository,
            watch,
            [],
            [
              `${repository} records no GitHub deployments and no published releases, so the factory has no ` +
                "deploy source for it and judged nothing. If its deploys reach Sentry or Datadog, schedule " +
                "the deploy watch for that provider instead.",
            ],
          ),
        ),
      ];
    }

    return this.watch(model, task, agent, input, watch);
  }

  public async watchSentry(
    model: LanguageModel,
    task: IncomingTask,
    agent: Agent,
    input: SentryDeployWatchInput,
  ): Promise<LabeledContent[]> {
    const { region, organization, project } = input;

    const { deploys, countErrors } = await SentryServices.projectSources(
      await task.credentials(sentryOAuth),
      { region, organization, project },
    );

    return this.watch(model, task, agent, input, {
      name: `sentry:${organization}/${project}`,
      deploysFrom: `the releases of the Sentry project ${organization}/${project}`,
      deploys,
      countErrors: async (range) => ({
        count: await countErrors(range),
        complete: true,
      }),
      errorsFrom: "the project's error events",
      evidence: { deploys: { sentry: deploys } },
    });
  }

  public async watchDatadog(
    model: LanguageModel,
    task: IncomingTask,
    agent: Agent,
    input: DatadogDeployWatchInput,
  ): Promise<LabeledContent[]> {
    const { deployQuery, errorMetric } = input;
    const datadog = await AlertServices.datadogTelemetry(task);

    return this.watch(model, task, agent, input, {
      name: `datadog:${deployQuery ?? ""}`,
      deploysFrom:
        deployQuery === undefined
          ? "the Datadog events that say deploy"
          : `the Datadog events matching "${deployQuery}"`,
      deploys: {
        listDeploys: (since) => datadog.listDeploys(since, deployQuery),
      },
      countErrors: async ({ from, to }) => {
        const series = await datadog.queryMetric({
          query: errorMetric,
          from,
          to,
        });

        return {
          count: series
            .flatMap(({ points }) => points)
            .reduce((sum, { value }) => sum + value, 0),
          complete: true,
        };
      },
      errorsFrom: `the Datadog metric query ${errorMetric}`,
      evidence: { telemetry: { datadog }, deploys: { datadog } },
    });
  }

  /**
   * Judges each deploy since the last run by the errors before and after it, and investigates the
   * first regression it finds as a production error whose remedy is a revert: an incident, an
   * evidence investigation, the coder agent's investigation of the code, and a pull request
   * reverting the change that raised the errors.
   *
   * Postcondition: at most `MAX_JUDGED_DEPLOYS` deploys are judged and at most one regression is
   * investigated, the watch's position moves past every deploy judged, so no deploy is judged
   * twice, and a deploy younger than the window, or whose errors couldn't be counted yet, waits
   * for a later run.
   *
   * @param model The model that investigates a regression's evidence.
   * @param task The run.
   * @param agent The connected factory agent, which proposes the coder and log search tasks.
   * @param input The repository and when a deploy counts as a regression.
   * @param watch Where the deploys and the error counts come from.
   * @return `deploys.md`, and a regression's `investigation.md` and `pull-request.md`.
   */
  private async watch(
    model: LanguageModel,
    task: IncomingTask,
    agent: Agent,
    input: DeployWatchInput,
    watch: DeployWatch,
  ): Promise<LabeledContent[]> {
    const { repository, windowMinutes } = input;
    const windowMs = windowMinutes * MINUTE_MS;
    const key = `deploys:${task.principal}:${repository}:${watch.name}`;
    const now = Date.now();
    const position = await WatermarkCommands.get(key);

    const since = new Date(
      typeof position?.since === "string"
        ? position.since
        : now - FIRST_RUN_LOOKBACK_MS,
    );

    const deploys = (
      await task.step(
        `Reading ${repository}'s deploys`,
        () => watch.deploys.listDeploys(since),
        { done: `Read ${repository}'s deploys` },
      )
    )
      .filter(({ deployedAt }) => deployedAt > since)
      .toSorted((a, b) => a.deployedAt.getTime() - b.deployedAt.getTime());

    const settled = deploys.filter(
      ({ deployedAt }) => deployedAt.getTime() + windowMs <= now,
    );

    const judged: JudgedDeploy[] = [];
    const reports: LabeledContent[] = [];

    for (const deploy of settled.slice(0, MAX_JUDGED_DEPLOYS)) {
      task.signal.throwIfAborted();

      const one = await this.judge(task, input, watch, deploy);

      judged.push(one);

      if (one.retry) {
        break;
      }

      await WatermarkCommands.set(key, {
        since: deploy.deployedAt.toISOString(),
      });

      if (one.verdict === "regression") {
        reports.push(
          ...(await this.investigate(model, task, agent, input, watch, one)),
        );

        break;
      }
    }

    if (position === undefined && judged.length === 0) {
      await WatermarkCommands.set(key, { since: since.toISOString() });
    }

    const waiting =
      deploys.length - judged.filter(({ retry }) => !retry).length;

    return [
      deploysReport(
        deploysMarkdown(repository, watch, judged, [
          ...(typeof watch.countErrors === "string" ? [watch.countErrors] : []),
          ...(deploys.length === 0
            ? [`No deploy was recorded since ${since.toISOString()}.`]
            : []),
          ...(waiting === 0
            ? []
            : [
                `${waiting} more ${waiting === 1 ? "deploy waits" : "deploys wait"} for a later run: one ` +
                  `younger than ${windowMinutes} minutes can't be judged yet, and a run stops at its first ` +
                  "regression and at a deploy it couldn't count the errors of.",
              ]),
        ]),
      ),
      ...reports,
    ];
  }

  private async judge(
    task: IncomingTask,
    input: DeployWatchInput,
    { countErrors }: DeployWatch,
    deploy: Deploy,
  ): Promise<JudgedDeploy> {
    const unjudged = { deploy, before: undefined, after: undefined };

    if (typeof countErrors === "string") {
      return {
        ...unjudged,
        verdict: "unjudged",
        note: "No error-rate source.",
      };
    }

    const at = deploy.deployedAt.getTime();
    const windowMs = input.windowMinutes * MINUTE_MS;

    const described = describeDeploy(deploy);

    try {
      const { before, after } = await task.step(
        `Counting errors around ${described}`,
        async () => ({
          before: await countErrors({
            from: new Date(at - windowMs),
            to: deploy.deployedAt,
          }),
          after: await countErrors({
            from: deploy.deployedAt,
            to: new Date(at + windowMs),
          }),
        }),
        { done: `Counted errors around ${described}` },
      );

      return isRegression(before, after, input)
        ? {
            deploy,
            before,
            after,
            verdict: "regression",
            note: `Errors rose from ${shownCount(before)} to ${shownCount(after)}.`,
          }
        : { deploy, before, after, verdict: "steady", note: "" };
    } catch (error) {
      task.signal.throwIfAborted();

      const retry = Date.now() - at < UNCOUNTED_RETRY_MS;

      return {
        ...unjudged,
        verdict: "unjudged",
        retry,
        note:
          `The errors couldn't be counted: ${errorMessage(error)}. ` +
          (retry
            ? "The next run tries again."
            : "It is passed over, since it was deployed too long ago to keep trying."),
      };
    }
  }

  private investigate(
    model: LanguageModel,
    task: IncomingTask,
    agent: Agent,
    {
      repository,
      baseBranch,
      openPullRequest,
      draft,
      logs,
      windowMinutes,
      model: coderModel,
    }: DeployWatchInput,
    watch: DeployWatch,
    { deploy, before, after }: JudgedDeploy,
  ) {
    const error: ReportedError = {
      source: "deploy",
      key: `deploy:${watch.name}:${deploy.version}:${deploy.deployedAt.toISOString()}`,
      url: deploy.url,
      title: `Errors rose after ${describeDeploy(deploy)} was deployed`,
      details: [
        `The release ${deploy.version} was deployed at ${deploy.deployedAt.toISOString()}.`,
        `In the ${windowMinutes} minutes before it there were ${shownCount(before)} errors, and in the ` +
          `${windowMinutes} minutes after it ${shownCount(after)}, counted from ${watch.errorsFrom}.`,
        "Find which change in this release raised the errors, by comparing it with the release before it.",
      ],
      remedy: "revert",
    };

    return ErrorServices.fixReportedError(
      model,
      task,
      agent,
      {
        repository,
        baseBranch,
        openPullRequest,
        draft,
        logs,
        model: coderModel,
      },
      error,
      watch.evidence,
    );
  }

  private logCounter(
    task: IncomingTask,
    agent: Agent,
    { logs, errorQuery }: GitHubDeployWatchInput,
  ): ErrorCounter | undefined {
    if (logs === undefined) {
      return undefined;
    }

    const adapter = LogServices.delegatedAdapters(agent, task, logs)[
      logs.provider
    ];

    if (adapter === undefined) {
      return undefined;
    }

    return async (range) => {
      const { records, complete } = await pullLogs(
        adapter,
        { query: errorQuery ?? DEFAULT_ERROR_QUERIES[logs.provider], ...range },
        task.signal,
        MAX_COUNT_LOG_PAGES,
      );

      return { count: records.length, complete };
    };
  }
}

export const DeployWatchServices = new Services();
