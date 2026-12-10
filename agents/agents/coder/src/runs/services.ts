import { errorMessage } from "@agentjam/lib-errors";
import { acceptanceOf, type LedgerRow } from "@agentjam/lib-harness";
import { TraceServices } from "@agentjam/lib-traces";
import type {
  IncomingTask,
  TaskUpdate,
  TaskUpdateOptions,
} from "@agentjam/sdk";
import { SandboxUnreachableError } from "e2b";
import { setTimeout as sleep } from "node:timers/promises";
import { BRANCH_PREFIX, MAX_CI_FIX_ROUNDS } from "../agent/constants.js";
import type {
  BranchChoice,
  ChangeContext,
  ChangeOccasion,
  ImplementChangeInput,
  JudgedChange,
  LedgerReview,
  PullRequestInfoFile,
  SkippedRun,
  StudyInput,
} from "../agent/types.js";
import {
  acceptanceArtifact,
  acceptanceNotes,
  ciReport,
  coldStartNote,
  fallbackTitle,
  gateNotes,
  judgedRows,
  labelNote,
  pullRequestBody,
  pullRequestInfoArtifact,
  pullRequestsInfoArtifact,
  recordingArtifact,
  report,
  resultReport,
  screenshotArtifact,
  taskKey,
  verificationNotes,
  withChangesNote,
  withMedia,
  withReviewsHint,
} from "../agent/utils.js";
import { TaskCheckpointCommands } from "../checkpoints/commands.js";
import type {
  CodedChange,
  PublishedResult,
  PushedChanges,
} from "../checkpoints/types.js";
import { githubOAuth } from "../connections/constants.js";
import { ConversationCommands } from "../conversations/commands.js";
import { SecretCommands } from "../credentials/commands.js";
import { CI_MONITOR_TIMEOUT_MS, CI_TIMEOUT_MS } from "../github/constants.js";
import { GitHubServices } from "../github/services.js";
import type {
  CiOutcome,
  CiProgress,
  PullRequestInfo,
  RepositoryPermission,
  RepositoryRef,
} from "../github/types.js";
import { describeCiProgress, parseRepository } from "../github/utils.js";
import {
  MAX_QUESTIONS,
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
  PULL_REQUESTS_FILE_PATH,
  QUESTION_REPLY_TIMEOUT_MS,
} from "../pi/constants.js";
import { PiServices } from "../pi/services.js";
import { type PiEvent, pullRequestFileSchema } from "../pi/types.js";
import { sessionId } from "../pi/utils.js";
import { ReviewWatchServices } from "../reviews/services.js";
import {
  MAX_SANDBOX_RECONNECTS,
  SANDBOX_RECONNECT_DELAY_MS,
  SANDBOX_TIMEOUT_MS,
} from "../sandbox/constants.js";
import { CodingSandbox } from "../sandbox/services.js";
import { templateTag } from "../sandbox/template.js";
import type { BootOptions, CodingRunResult } from "../sandbox/types.js";
import { requesterFacing } from "../sandbox/utils.js";
import { SessionBackupServices } from "../sessionBackups/services.js";
import { RepoSnapshotServices } from "../snapshots/services.js";
import type {
  PlannedPullRequest,
  PublishedPullRequest,
  SplitChange,
  SplitPullRequest,
} from "../splits/types.js";
import {
  computeStackedAbove,
  constructPullRequestsInfo,
  constructSplitRecord,
  describeSplitCi,
  parseManifest,
  planPullRequests,
  splitOutcome,
} from "../splits/utils.js";
import { SteeringServices } from "../steering/services.js";
import { countChanges } from "../steering/utils.js";
import { WEBM_FLAW } from "../task/constants.js";
import { TaskServices } from "../task/services.js";
import type { Media, Recording, Recordings, TaskBrief } from "../task/types.js";
import { openWebm } from "../task/utils.js";
import type {
  BranchPlan,
  Reconnection,
  RepositoryRequest,
  Resumption,
  SandboxSession,
  SandboxWork,
  Study,
  StudyDelivery,
} from "./types.js";

class Services {
  public async reachRepository(
    task: IncomingTask,
    { repository, model }: RepositoryRequest,
    permission: RepositoryPermission,
  ) {
    if (!(await CodingSandbox.supportsModel(model))) {
      throw new Error(
        `${model} isn't available, since the agent's operator hasn't stored its provider's API key.`,
      );
    }

    const token = await task.credentials(githubOAuth);

    const accessible = await GitHubServices.waitForAccess(
      task,
      token,
      parseRepository(repository),
      permission,
    );

    return { token, repository: accessible };
  }

  /**
   * Makes the change a task asks for in a sandboxed checkout of its repository and opens a pull
   * request with it, or pushes it to an existing one, asking the requester for repository access
   * first if the app lacks it.
   *
   * Postcondition: the sandbox is kept for a follow-up of a one-off task, or closed, and its cost and
   * the model's cost are billed to the task; on success, the principal's snapshot of the repository
   * is refreshed. A run with nothing to do
   * started no sandbox and reported a cost of nothing.
   *
   * @param task An Implement Change or Maintain Repository task.
   * @param given The task's input, as Implement Change takes it.
   * @param occasionOf Works out what the task works from, or that it has nothing to do.
   * @throws If the model isn't available, access is never granted, or the coding run fails.
   */
  public async changeRepository(
    task: IncomingTask,
    given: ImplementChangeInput,
    occasionOf: (
      context: ChangeContext,
    ) => Promise<ChangeOccasion | SkippedRun>,
  ) {
    const sent = await TaskServices.brief(task, { attachments: "all" });

    const { token, repository } = await this.reachRepository(
      task,
      given,
      "push",
    );

    const occasion = await occasionOf({
      task,
      token,
      repository,
      input: given,
      brief: sent,
    });

    if ("skipped" in occasion) {
      await task.deliver(report(occasion.skipped));

      return;
    }

    const { brief, plan, purpose, ciFailures } = occasion;
    const repositoryRef = parseRepository(repository.fullName);

    const input = {
      ...given,
      ...(occasion.linkIssue && { linkIssue: occasion.linkIssue }),
    };

    const session: SandboxSession = {
      token,
      repository,
      plan,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      job: "pullRequest",
      session: occasion.session,
      continues: given.continueFrom ?? task.previous?.id,
      keepsLedger: true,
      maxPullRequests: plan.target.kind === "new" ? given.maxPullRequests : 1,
      brief,
    };

    await this.inSandbox(task, session, async (sandbox, resumption) => {
      const { checkpoint } = resumption;

      if (ciFailures.length > 0 && !resumption.reconnected) {
        await TaskServices.writeCiLogs(sandbox, ciFailures);
      }

      const resumedSplit = await this.resumeSplit(sandbox, session, resumption);

      if (resumedSplit) {
        return this.publishSplit(task, sandbox, session, input, occasion, {
          split: resumedSplit,
          records: checkpoint?.pullRequests ?? [],
        });
      }

      const pushed =
        checkpoint?.pushedSha !== undefined && checkpoint.summary !== undefined
          ? {
              pushedSha: checkpoint.pushedSha,
              summary: checkpoint.summary,
              notes: checkpoint.notes ?? [],
              ...(checkpoint.acceptance && {
                acceptance: checkpoint.acceptance,
              }),
            }
          : await this.codeAndPush(
              task,
              sandbox,
              session,
              input,
              resumption,
              occasion.prompt,
            );

      if (pushed === undefined) {
        return;
      }

      if ("planned" in pushed) {
        return this.publishSplit(task, sandbox, session, input, occasion, {
          split: pushed,
          records: checkpoint?.pullRequests ?? [],
        });
      }

      const media = await this.deliverMedia(task, sandbox);
      await sandbox.deliverOutputs(task);

      const { result, pullRequest } =
        checkpoint?.result !== undefined && checkpoint.pullRequest
          ? { result: checkpoint.result, pullRequest: checkpoint.pullRequest }
          : await this.publishResult(
              task,
              sandbox,
              repositoryRef,
              plan,
              input,
              pushed,
              media,
            );

      const info = {
        repository: repository.fullName,
        ...pullRequest,
        branch: plan.branch,
      };

      if (plan.target.kind === "new") {
        await ConversationCommands.record({
          principal: task.principal,
          repositoryId: repository.id,
          pullRequest: pullRequest.number,
          sessionId: occasion.session.id,
          branch: plan.branch,
          purpose,
        });
      }

      const isWatched = await ReviewWatchServices.subscribeRequester(
        task,
        { ...info, repositoryId: repository.id },
        input,
      );

      const changes = () => SteeringServices.find(task)?.changes ?? [];

      const reported = (text: string) => {
        const steered = withChangesNote(text, changes());

        return report(isWatched ? steered : withReviewsHint(steered, info));
      };

      const shown = withMedia(result, media);

      await task.deliver(pullRequestInfoArtifact(info));
      await task.deliver(reported(shown));

      if (pushed.acceptance) {
        await task.deliver(acceptanceArtifact(pushed.acceptance));
      }

      const pushedSha =
        (await this.pushChanges(task, sandbox, occasion.prompt)) ??
        pushed.pushedSha;

      const ciResult =
        input.monitorCi &&
        (await this.monitorCi(
          task,
          sandbox,
          repositoryRef,
          pushedSha,
          occasion.prompt,
        ));

      await this.pushChanges(task, sandbox, occasion.prompt);

      if (ciResult || changes().length > 0) {
        await task.deliver(
          reported(ciResult ? ciReport(shown, ciResult) : shown),
        );
      }
    });
  }

  /**
   * Has pi make the task's change, continuing from what an earlier attempt left in a reconnected
   * sandbox, has the change reviewed against its acceptance rows, then pushes the branch and
   * records the push in the task's checkpoint.
   *
   * A task that names an investigation to continue from, or follows up on an earlier task, carries
   * on that conversation when the sandbox still holds it, and otherwise starts from the request
   * alone, which never fails the task and is noted for its report.
   *
   * Postcondition: when pi committed nothing since the checkout, a report saying so was delivered
   * and nothing was pushed. A change pi split into several pull requests is reviewed but not
   * pushed, which publishing it does branch by branch.
   *
   * @param task The Implement Change task.
   * @param sandbox The sandbox holding the task's checkout.
   * @param session The task's branches, model and brief.
   * @param input The task's input.
   * @param resumption Whether the sandbox is an earlier attempt's.
   * @param prompt The prompt that opens pi's work on the task.
   * @return The pushed commit, pi's summary, the notes for the report and how the change stood
   * against its acceptance rows, the split change instead when pi wrote a manifest, or undefined
   * when there was nothing to push.
   * @throws If the coding run fails, or pi's manifest breaks the rules of a split.
   */
  private async codeAndPush(
    task: IncomingTask,
    sandbox: CodingSandbox,
    session: SandboxSession,
    { continueFrom }: ImplementChangeInput,
    resumption: Resumption,
    prompt: string,
  ): Promise<PushedChanges | SplitChange | undefined> {
    const { plan, model, brief } = session;
    const continued = await sandbox.continuesEarlierSession();
    const earlier = continueFrom ?? task.previous?.id;

    const notes =
      earlier === undefined || continued ? [] : [coldStartNote(earlier)];

    const run = await task.step(
      `Coding on ${plan.branch} with ${model}`,
      async () => {
        const coded = await this.code(
          task,
          sandbox,
          PiServices.openingPrompt(prompt, resumption, continued),
        );

        if (coded.failure) {
          throw new Error(`The coding run failed: ${coded.failure}`);
        }

        return coded;
      },
      { done: `Finished coding on ${plan.branch} with ${model}` },
    );

    const runs = [
      run,
      ...(await this.applyPendingChanges(task, sandbox, prompt)),
    ];

    const summaries = () =>
      runs
        .map(({ summary }) => summary)
        .filter(Boolean)
        .join("\n\n");

    const planned = await this.planSplit(sandbox, session);

    if (planned) {
      return this.reviewSplit(task, sandbox, session, prompt, {
        planned,
        runs,
        notes,
      });
    }

    if ((await sandbox.commitCountSinceCheckout()) === 0) {
      const media = await this.deliverMedia(task, sandbox);
      await sandbox.deliverOutputs(task);

      await task.deliver(
        report(
          withMedia(
            resultReport("No changes were made.", summaries(), notes),
            media,
          ),
        ),
      );

      return undefined;
    }

    let reviewed = await this.holdToLedger(task, sandbox, brief);

    for (
      let steered = await this.applyPendingChanges(task, sandbox, prompt);
      steered.length > 0;
      steered = await this.applyPendingChanges(task, sandbox, prompt)
    ) {
      runs.push(...steered);
      reviewed = await this.holdToLedger(task, sandbox, brief);
    }

    const verification = await TaskServices.verification(sandbox);
    const lastRun = runs.at(-1) ?? run;

    const pushed: PushedChanges = {
      pushedSha: await task.step(
        `Pushing ${plan.branch}`,
        async () => sandbox.push(await task.credentials(githubOAuth)),
        { done: `Pushed ${plan.branch}` },
      ),
      summary: [summaries(), reviewed.repair?.summary]
        .filter(Boolean)
        .join("\n\n"),
      notes: [
        ...notes,
        ...gateNotes((reviewed.repair ?? lastRun).gate),
        ...verificationNotes(verification),
        ...acceptanceNotes(reviewed),
      ],
      ...(reviewed.rows.length > 0 && {
        acceptance: acceptanceOf(reviewed.rows),
      }),
    };

    await TaskCheckpointCommands.savePush(taskKey(task), pushed);

    return pushed;
  }

  /**
   * Holds a committed change to the task's acceptance rows before it is pushed: a reviewer that
   * never saw pi's conversation judges the change against each row, and when it finds rows unmet,
   * pi gets one round to repair them and the reviewer judges the repaired change again.
   *
   * Postcondition: the checkout holds only what pi committed, and its ledger the rows as the last
   * review left them. A review that leaves no verdicts, or a repair that fails, never fails the
   * task: the rows stay as they were last judged.
   *
   * @param task The Implement Change task.
   * @param sandbox The sandbox holding the committed change.
   * @param brief What the requester sent, with the rows they handed over.
   * @return The rows as the last review left them, none when the task kept no rows, and the
   * repair run when there was one.
   * @throws If the task is canceled during a review.
   */
  private async holdToLedger(
    task: IncomingTask,
    sandbox: CodingSandbox,
    brief: TaskBrief,
  ): Promise<LedgerReview> {
    const rows = await TaskServices.ledger(sandbox, brief);

    if (rows.length === 0) {
      return { rows, repair: undefined, comments: [] };
    }

    const counted = `${rows.length} acceptance ${rows.length === 1 ? "row" : "rows"}`;

    const first = await task.step(
      `Reviewing the change against ${counted}`,
      () => this.judge(task, sandbox, rows),
      { done: `Reviewed the change against ${counted}` },
    );

    const failed = first.rows.filter(({ verdict }) => verdict === "fail");

    await TaskServices.writeLedger(sandbox, first.rows);

    if (failed.length === 0) {
      return { ...first, repair: undefined };
    }

    const unmet = `${failed.length} unmet acceptance ${failed.length === 1 ? "row" : "rows"}`;

    const repair = await task.step(
      `Repairing ${unmet}`,
      () =>
        this.code(
          task,
          sandbox,
          PiServices.repairPrompt({ failed, comments: first.comments }),
        ),
      { done: `Finished repairing ${unmet}` },
    );

    if (repair.commitCount === 0) {
      return { ...first, repair };
    }

    const second = await this.judge(task, sandbox, rows);

    await TaskServices.writeLedger(sandbox, second.rows);

    return { ...second, repair };
  }

  private async planSplit(
    sandbox: CodingSandbox,
    { plan, maxPullRequests }: SandboxSession,
  ) {
    if (maxPullRequests === 1) return undefined;

    const manifest = await sandbox.readTextFile(PULL_REQUESTS_FILE_PATH);

    if (manifest === undefined) return undefined;

    return planPullRequests(parseManifest(manifest), plan, maxPullRequests);
  }

  private async resumeSplit(
    sandbox: CodingSandbox,
    session: SandboxSession,
    { checkpoint, reconnected }: Resumption,
  ): Promise<SplitChange | undefined> {
    if (
      !reconnected ||
      checkpoint?.pullRequests === undefined ||
      checkpoint.summary === undefined
    ) {
      return undefined;
    }

    const planned = await this.planSplit(sandbox, session);

    return (
      planned && {
        planned,
        coded: {
          summary: checkpoint.summary,
          notes: checkpoint.notes ?? [],
          ...(checkpoint.acceptance && { acceptance: checkpoint.acceptance }),
        },
      }
    );
  }

  /**
   * Has each pull request of a split change reviewed on its own: a reviewer that never saw pi's
   * conversation judges each branch's diff against its own base and the rows the manifest gives
   * it, then the requester's pending changes are applied and the split is reviewed again.
   *
   * Postcondition: the task's checkpoint holds the change's summary, notes and acceptance, and the
   * ledger every row as its pull request's review left it.
   *
   * @param task The Implement Change task.
   * @param sandbox The sandbox holding the split branches.
   * @param session The task's branches and brief.
   * @param prompt The prompt that opened pi's work on the task.
   * @param coding The pull requests as pi's manifest planned them, pi's runs so far and the notes
   * for the report.
   * @return The split as last planned and its coded change.
   * @throws If a run applying changes fails, or the manifest stops following the rules of a split.
   */
  private async reviewSplit(
    task: IncomingTask,
    sandbox: CodingSandbox,
    session: SandboxSession,
    prompt: string,
    {
      planned,
      runs,
      notes,
    }: {
      planned: PlannedPullRequest[];
      runs: CodingRunResult[];
      notes: string[];
    },
  ): Promise<SplitChange> {
    let current = planned;
    let reviewed = await this.judgeSplit(task, sandbox, session.brief, current);

    for (
      let steered = await this.applyPendingChanges(task, sandbox, prompt);
      steered.length > 0;
      steered = await this.applyPendingChanges(task, sandbox, prompt)
    ) {
      runs.push(...steered);
      current = (await this.planSplit(sandbox, session)) ?? current;
      reviewed = await this.judgeSplit(task, sandbox, session.brief, current);
    }

    const verification = await TaskServices.verification(sandbox);

    const coded: CodedChange = {
      summary: runs
        .map(({ summary }) => summary)
        .filter(Boolean)
        .join("\n\n"),
      notes: [
        ...notes,
        ...gateNotes(runs.at(-1)?.gate),
        ...verificationNotes(verification),
        ...acceptanceNotes(reviewed),
      ],
      ...(reviewed.rows.length > 0 && {
        acceptance: acceptanceOf(reviewed.rows),
      }),
    };

    await TaskCheckpointCommands.saveCoded(taskKey(task), coded);

    return { planned: current, coded };
  }

  private async judgeSplit(
    task: IncomingTask,
    sandbox: CodingSandbox,
    brief: TaskBrief,
    planned: PlannedPullRequest[],
  ): Promise<LedgerReview> {
    const rows = await TaskServices.ledger(sandbox, brief);
    const judged: JudgedChange[] = [];

    for (const { branch, baseBranch, rows: ids } of planned) {
      const owned = rows.filter(({ id }) => ids.includes(id));

      if (owned.length === 0) continue;

      const counted = `${owned.length} acceptance ${owned.length === 1 ? "row" : "rows"}`;

      await sandbox.switchBranch(branch, baseBranch);

      judged.push(
        await task.step(
          `Reviewing ${branch} against ${counted}`,
          () => this.judge(task, sandbox, owned),
          { done: `Reviewed ${branch} against ${counted}` },
        ),
      );
    }

    const verdicts = judged.flatMap((change) => change.rows);

    const merged = rows.map(
      (row) => verdicts.find(({ id }) => id === row.id) ?? row,
    );

    if (rows.length > 0) await TaskServices.writeLedger(sandbox, merged);

    return {
      rows: merged,
      repair: undefined,
      comments: judged.flatMap(({ comments }) => comments),
    };
  }

  /**
   * Publishes a split change: pushes each pull request's branch and opens its pull request, in the
   * manifest's order, each stacked on the one it builds on, records each one's conversation and
   * subscribes the requester to its reviews, then reports them all and watches their CI.
   *
   * Postcondition: the task's checkpoint holds how far each pull request got, so a resumed attempt
   * pushes only the branches that moved and opens only the pull requests it hasn't yet.
   *
   * @param task The Implement Change task.
   * @param sandbox The sandbox holding the split branches.
   * @param session The task's repository and branches.
   * @param input The task's input, with the draft, labels, linked issue and CI options.
   * @param occasion The conversation the task records each pull request in, and its opening prompt.
   * @param publication The reviewed split, and what the checkpoint holds of an earlier attempt.
   */
  private async publishSplit(
    task: IncomingTask,
    sandbox: CodingSandbox,
    { repository, plan }: SandboxSession,
    input: ImplementChangeInput,
    { session, purpose, prompt }: ChangeOccasion,
    {
      split: { planned, coded },
      records,
    }: { split: SplitChange; records: SplitPullRequest[] },
  ) {
    const repositoryRef = parseRepository(repository.fullName);
    const token = await task.credentials(githubOAuth);
    let published: PublishedPullRequest[] = [];

    const media = await this.deliverMedia(task, sandbox);
    await sandbox.deliverOutputs(task);

    const saveRecords = (done: SplitPullRequest[]) =>
      TaskCheckpointCommands.savePullRequests(taskKey(task), [
        ...done,
        ...records.filter(
          ({ branch }) => !done.some((record) => record.branch === branch),
        ),
      ]);

    for (const entry of planned) {
      const record = records.find(({ branch }) => branch === entry.branch);
      const done = published.map(constructSplitRecord);

      const pushedSha = await this.pushSplitBranch(
        task,
        sandbox,
        token,
        entry.branch,
        record?.pushedSha,
      );

      await saveRecords([
        ...done,
        { ...record, id: entry.id, branch: entry.branch, pushedSha },
      ]);

      const parent = published.find(({ id }) => id === entry.parent);

      const opened =
        record?.number !== undefined && record.url !== undefined
          ? { number: record.number, url: record.url, labelFailure: undefined }
          : await this.openSplitPullRequest(
              task,
              sandbox,
              token,
              repositoryRef,
              input,
              {
                entry,
                stackedOn: parent
                  ? {
                      number: parent.number,
                      url: parent.url,
                      headBranch: parent.branch,
                      baseBranch: parent.baseBranch,
                    }
                  : plan.target.kind === "new"
                    ? plan.target.stackedOn
                    : undefined,
                linksIssue: entry === planned.at(-1),
                summary: coded.summary,
                media,
              },
            );

      published = [...published, { ...entry, pushedSha, ...opened }];
      await saveRecords(published.map(constructSplitRecord));
    }

    const unwatched: PullRequestInfoFile[] = [];

    for (const { number, url, branch } of published) {
      const info = { repository: repository.fullName, number, url, branch };

      await ConversationCommands.record({
        principal: task.principal,
        repositoryId: repository.id,
        pullRequest: number,
        sessionId: session.id,
        branch,
        purpose,
      });

      const isWatched = await ReviewWatchServices.subscribeRequester(
        task,
        { ...info, repositoryId: repository.id },
        input,
      );

      if (!isWatched) unwatched.push(info);
    }

    const changes = () => SteeringServices.find(task)?.changes ?? [];

    const reported = (text: string) =>
      report(
        unwatched.reduce(
          (hinted, info) => withReviewsHint(hinted, info),
          withChangesNote(text, changes()),
        ),
      );

    const [bottom] = published;

    const result = resultReport(
      splitOutcome(published, input.draft),
      coded.summary,
      coded.notes,
    );

    const shown = withMedia(result, media);

    if (bottom) {
      await task.deliver(
        pullRequestInfoArtifact({
          repository: repository.fullName,
          number: bottom.number,
          url: bottom.url,
          branch: bottom.branch,
        }),
      );
    }

    await task.deliver(
      pullRequestsInfoArtifact(
        constructPullRequestsInfo(repository.fullName, published),
      ),
    );

    await task.deliver(reported(shown));

    if (coded.acceptance) {
      await task.deliver(acceptanceArtifact(coded.acceptance));
    }

    published = await this.pushSplitChanges(task, sandbox, published, prompt);

    const monitored =
      input.monitorCi &&
      (await this.monitorSplitCi(
        task,
        sandbox,
        repositoryRef,
        published,
        prompt,
      ));

    if (monitored) published = monitored.published;

    await this.pushSplitChanges(task, sandbox, published, prompt);

    if (monitored || changes().length > 0) {
      await task.deliver(
        reported(monitored ? ciReport(shown, monitored.text) : shown),
      );
    }
  }

  private async openSplitPullRequest(
    task: IncomingTask,
    sandbox: CodingSandbox,
    token: string,
    repository: RepositoryRef,
    { draft, labels, linkIssue }: ImplementChangeInput,
    {
      entry,
      stackedOn,
      linksIssue,
      summary,
      media,
    }: {
      entry: PlannedPullRequest;
      stackedOn: PullRequestInfo | undefined;
      linksIssue: boolean;
      summary: string;
      media: Media;
    },
  ) {
    const description = await sandbox.readTextFile(entry.descriptionPath);

    const opened = task.resumed
      ? await GitHubServices.findOpenPullRequest(
          token,
          repository,
          entry.branch,
        )
      : undefined;

    const { number, url } =
      opened ??
      (await GitHubServices.createPullRequest(token, repository, {
        title: entry.title,
        body: pullRequestBody(
          description ?? summary,
          stackedOn,
          linksIssue ? linkIssue : undefined,
          media,
        ),
        head: entry.branch,
        base: entry.baseBranch,
        draft,
      }));

    return {
      number,
      url,
      labelFailure: await this.label(token, repository, number, labels),
    };
  }

  private async pushSplitBranch(
    task: IncomingTask,
    sandbox: CodingSandbox,
    token: string,
    branch: string,
    pushedSha: string | undefined,
  ) {
    if (
      pushedSha !== undefined &&
      (await sandbox.branchHead(branch)) === pushedSha
    ) {
      return pushedSha;
    }

    return task.step(
      `Pushing ${branch}`,
      () => sandbox.pushBranch(token, branch, pushedSha),
      {
        done: `Pushed ${branch}`,
      },
    );
  }

  private async pushMovedBranches(
    task: IncomingTask,
    sandbox: CodingSandbox,
    published: PublishedPullRequest[],
  ) {
    const token = await task.credentials(githubOAuth);
    const pushed: PublishedPullRequest[] = [];

    for (const entry of published) {
      pushed.push({
        ...entry,
        pushedSha: await this.pushSplitBranch(
          task,
          sandbox,
          token,
          entry.branch,
          entry.pushedSha,
        ),
      });
    }

    await TaskCheckpointCommands.savePullRequests(
      taskKey(task),
      pushed.map(constructSplitRecord),
    );

    return pushed;
  }

  private async pushSplitChanges(
    task: IncomingTask,
    sandbox: CodingSandbox,
    published: PublishedPullRequest[],
    prompt: string,
  ) {
    const runs = await this.applyPendingChanges(task, sandbox, prompt);

    return runs.length === 0
      ? published
      : this.pushMovedBranches(task, sandbox, published);
  }

  private async publishResult(
    task: IncomingTask,
    sandbox: CodingSandbox,
    repository: RepositoryRef,
    plan: BranchPlan,
    input: ImplementChangeInput,
    { summary, notes }: PushedChanges,
    media: Media,
  ): Promise<PublishedResult> {
    const { text, pullRequest } = await this.publish(
      task,
      sandbox,
      await task.credentials(githubOAuth),
      repository,
      plan,
      input,
      summary,
      media,
    );

    const published = {
      result: resultReport(text, summary, notes),
      pullRequest,
    };

    await TaskCheckpointCommands.saveResult(taskKey(task), published);

    return published;
  }

  /**
   * Runs one of the jobs that read a repository without pushing: reaches the repository with
   * read access, checks out the branch the input names in a sandbox with the task's request and
   * attachments in its task directory, runs pi on the request with the input's model, and hands
   * the finished run to the job to read its output out and deliver it. A follow-up of a job that
   * keeps a session continues the followed task's conversation when the sandbox still holds it.
   *
   * @param task The task being studied for.
   * @param input The repository and the branch or pull request to read, and the model chosen.
   * @param study Which job runs, whether it keeps a session, and how it reads.
   * @param deliver Reads the job's output from the sandbox and delivers it.
   * @throws If the model isn't available, access is never granted or the run fails.
   */
  public async study(
    task: IncomingTask,
    input: StudyInput,
    { job, keepsSession, activity, done, subject }: Study,
    deliver: StudyDelivery,
  ) {
    const brief = await TaskServices.brief(task, { attachments: "all" });

    const { token, repository } = await this.reachRepository(
      task,
      input,
      "read",
    );

    const plan = await this.planBranches(
      task,
      token,
      parseRepository(repository.fullName),
      repository.defaultBranch,
      input,
    );

    const session: SandboxSession = {
      token,
      repository,
      plan,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      job,
      session: keepsSession
        ? {
            id: sessionId(task.id),
            forkFrom: task.previous && sessionId(task.previous.id),
          }
        : undefined,
      continues: task.previous?.id,
      keepsLedger: false,
      maxPullRequests: 1,
      brief,
    };

    await this.inSandbox(task, session, async (sandbox, resumption) => {
      const prompt = PiServices.openingPrompt(
        PiServices.taskPrompt(job, brief),
        resumption,
        await sandbox.continuesEarlierSession(),
      );

      const run = await task.step(
        `${activity} ${plan.branch} with ${input.model}`,
        async () => {
          const studied = await this.code(task, sandbox, prompt);

          if (studied.failure) {
            throw new Error(`${subject} failed: ${studied.failure}`);
          }

          return studied;
        },
        { done: `${done} ${plan.branch} with ${input.model}` },
      );

      const runs = [
        run,
        ...(await this.applyPendingChanges(task, sandbox, prompt)),
      ];

      const summaries = runs.map(({ summary }) => summary).filter(Boolean);

      await sandbox.deliverOutputs(task);

      await deliver(
        sandbox,
        { ...(runs.at(-1) ?? run), summary: summaries.join("\n\n") },
        repository,
      );
    });
  }

  public async deliverMedia(
    task: IncomingTask,
    sandbox: CodingSandbox,
  ): Promise<Media> {
    const shots = await TaskServices.screenshots(sandbox);

    for (const shot of shots.taken)
      await task.deliver(screenshotArtifact(shot));

    const recordings = await this.deliverRecordings(
      task,
      await TaskServices.recordings(sandbox),
    );

    return { shots, recordings };
  }

  private async deliverRecordings(
    task: IncomingTask,
    { taken, skipped, otherFiles }: Recordings,
  ): Promise<Recordings> {
    const delivered: Recording[] = [];
    const refused = [...skipped];

    for (const recording of taken) {
      const video = await openWebm(recording.stream);

      if (video === undefined) {
        refused.push({ name: recording.name, reason: WEBM_FLAW });
      } else {
        await task.deliver(recordingArtifact({ ...recording, stream: video }));
        delivered.push(recording);
      }
    }

    return { taken: delivered, skipped: refused, otherFiles };
  }

  /**
   * Gives `work` a sandbox with a checkout of a task's repository, then snapshots it for the
   * principal's next task on the repository. A resumed task reconnects to the sandbox its earlier
   * attempt recorded, and boots a new one from what that attempt pushed when the sandbox is gone. A
   * follow-up adopts the sandbox the task it follows up on kept, and boots a new one when there is
   * none it can use.
   *
   * Postcondition: unless the task moved to another session, which reconnects to the sandbox, the
   * sandbox's cost since it booted or was adopted is billed to the task, and the task's checkpoint is
   * removed. A one-off task backs up the pi session and keeps the sandbox for a follow-up, whatever
   * its outcome, unless the connection to it was lost or it can't be kept; a scheduled or triggered
   * run closes it. A task that moved before its new sandbox was recorded closes it and keeps the
   * checkpoint as it was. When `work` succeeds, the principal's snapshot of the repository is
   * refreshed, with a kept checkout set aside meanwhile so the snapshot holds none of it.
   *
   * @param task The task the sandbox is for.
   * @param session The repository, branches, model and pi job to boot the sandbox with, and the
   * requester's brief, which a newly checked out sandbox's task directory is filled with.
   * @param work What the task does in the checked out sandbox.
   */
  public async inSandbox(
    task: IncomingTask,
    {
      token,
      repository,
      plan,
      model,
      thinkingLevel,
      job,
      session,
      continues,
      keepsLedger,
      maxPullRequests,
      brief,
    }: SandboxSession,
    work: SandboxWork,
  ) {
    const checkpoint = task.resumed
      ? ((await TaskCheckpointCommands.find(taskKey(task))) ?? undefined)
      : undefined;

    const options: BootOptions = {
      taskId: task.id,
      chain: task.chain.root,
      snapshotId: undefined,
      repository: repository.fullName,
      ...plan,
      user: await GitHubServices.getUser(token),
      model,
      thinkingLevel,
      job,
      session,
      keepsLedger,
      maxPullRequests,
      branchPushed: checkpoint?.pushedSha !== undefined,
      secrets: await SecretCommands.forRepository(
        task.principal,
        repository.id,
      ),
    };

    const reconnected =
      checkpoint &&
      (await CodingSandbox.reconnect(checkpoint, options).catch(
        (error: unknown) => {
          throw requesterFacing(error);
        },
      ));

    const adopted =
      !checkpoint && task.previous
        ? await this.adoptSandbox(task, task.previous.id, options)
        : undefined;

    let sandbox =
      reconnected ??
      adopted ??
      (await this.bootSandbox(task, repository.id, options));

    let resumption: Resumption = {
      checkpoint,
      reconnected: reconnected !== undefined,
      adopted: adopted !== undefined,
      leftOut: [],
    };

    let recorded = reconnected !== undefined;
    let failure: unknown;

    const steering = SteeringServices.start(task, checkpoint?.changes);

    try {
      if (!recorded) {
        if (!adopted) await sandbox.checkout(token);

        await SessionBackupServices.restore(task, sandbox, {
          session,
          continues,
          repository: repository.fullName,
        });

        resumption.leftOut = await TaskServices.write(
          sandbox,
          brief,
          task.signal,
        );

        task.signal.throwIfAborted();

        await TaskCheckpointCommands.saveSandbox(
          taskKey(task),
          sandbox.checkpoint,
        );

        await steering.save();
        recorded = true;
      }

      for (let drops = 1; ; drops++) {
        try {
          await work(sandbox, resumption);

          break;
        } catch (error) {
          const again = await this.reachAgain(
            task,
            sandbox,
            options,
            error,
            drops,
          );

          if (again === undefined) {
            throw error;
          }

          ({ sandbox, resumption } = again);
        }
      }

      await this.refreshSnapshot(task, sandbox, repository.id);
    } catch (error) {
      failure = error;
      throw requesterFacing(error);
    } finally {
      await SteeringServices.end(task);

      if (!task.handedOver) {
        const keepable =
          recorded && !(failure instanceof SandboxUnreachableError);

        await this.releaseSandbox(task, sandbox, keepable);

        await TaskCheckpointCommands.remove(taskKey(task));
      } else if (!recorded) {
        await sandbox.close(task);
      }
    }
  }

  private async adoptSandbox(
    task: IncomingTask,
    previousId: string,
    options: BootOptions,
  ) {
    try {
      const adopted = await CodingSandbox.adopt(previousId, options);

      if (adopted) {
        await task.update(
          `Picked up the earlier task's sandbox for ${options.repository}, with everything it left`,
        );
      }

      return adopted;
    } catch (error) {
      console.error(
        `Couldn't adopt the sandbox task ${previousId} kept for task ${task.id}:`,
        errorMessage(error),
      );

      return undefined;
    }
  }

  private async releaseSandbox(
    task: IncomingTask,
    sandbox: CodingSandbox,
    keepable: boolean,
  ) {
    if (!keepable || task.scheduleId !== undefined) {
      return sandbox.close(task);
    }

    await SessionBackupServices.save(task, sandbox);
    await sandbox.keep(task);
  }

  private async reachAgain(
    task: IncomingTask,
    sandbox: CodingSandbox,
    options: BootOptions,
    error: unknown,
    drops: number,
  ): Promise<Reconnection | undefined> {
    if (
      !(error instanceof SandboxUnreachableError) ||
      drops > MAX_SANDBOX_RECONNECTS ||
      task.signal.aborted
    ) {
      return undefined;
    }

    const { sandboxId } = sandbox.checkpoint;

    console.warn(
      `Lost the connection to sandbox ${sandboxId} of task ${task.id}, reconnecting (${drops} of ${MAX_SANDBOX_RECONNECTS}):`,
      error.message,
    );

    await sleep(SANDBOX_RECONNECT_DELAY_MS, undefined, {
      signal: task.signal,
    }).catch(() => undefined);

    const checkpoint =
      (await TaskCheckpointCommands.find(taskKey(task))) ?? undefined;

    // WARNING: whatever pi printed while the connection was down is lost, so the model's cost for
    // that stretch is never billed.
    const reconnected =
      checkpoint &&
      !task.signal.aborted &&
      (await CodingSandbox.reconnect(checkpoint, options).catch(
        (reconnectError: unknown) => {
          console.warn(
            `Reconnecting to sandbox ${sandboxId} of task ${task.id} failed:`,
            errorMessage(reconnectError),
          );

          return undefined;
        },
      ));

    if (!reconnected) {
      console.warn(
        `Couldn't reconnect to sandbox ${sandboxId} of task ${task.id}`,
      );

      return undefined;
    }

    await task.update("Reconnected to the sandbox after losing the connection");

    return {
      sandbox: reconnected,
      resumption: {
        checkpoint,
        reconnected: true,
        adopted: false,
        leftOut: [],
      },
    };
  }

  private async bootSandbox(
    task: IncomingTask,
    repositoryId: number,
    options: BootOptions,
  ) {
    return task.step(
      `Starting a sandbox for ${options.repository}`,
      async () =>
        CodingSandbox.boot({
          ...options,
          snapshotId: await RepoSnapshotServices.claim(
            task.principal,
            repositoryId,
            await templateTag(),
          ),
        }),
      { done: `Started a sandbox for ${options.repository}` },
    );
  }

  /**
   * Decides which branch the task works on and which branch its pull request targets: a new
   * branch from the base branch, a new branch stacked on another pull request's branch, or an
   * existing pull request's branch.
   *
   * @param task The task being planned.
   * @param token The requester's GitHub App user access token.
   * @param repository The task's repository.
   * @param defaultBranch The repository's default branch.
   * @param input The task's input.
   * @return The pull request target, its base branch, the branch to work on, and whether that
   * branch is the agent's own, so its history may be rewritten and pushed with a lease.
   * @throws If the pull request to stack on or push to isn't open in the repository, or its
   * branch is the default branch.
   */
  public async planBranches(
    task: IncomingTask,
    token: string,
    repository: RepositoryRef,
    defaultBranch: string,
    input: BranchChoice,
  ): Promise<BranchPlan> {
    const newBranch = `${BRANCH_PREFIX}${task.id.slice(0, 8)}`;

    if (input.pullRequest !== undefined) {
      const pullRequest = await GitHubServices.getPullRequest(
        token,
        repository,
        input.pullRequest,
      );

      if (pullRequest.headBranch === defaultBranch) {
        throw new Error(
          `Pull request #${pullRequest.number} comes from the default branch, which the agent never pushes to.`,
        );
      }

      return {
        target: { kind: "existing", pullRequest },
        baseBranch: pullRequest.baseBranch,
        branch: pullRequest.headBranch,
        rewritable: pullRequest.headBranch.startsWith(BRANCH_PREFIX),
      };
    }

    if (input.stackOn !== undefined) {
      const stackedOn = await GitHubServices.getPullRequest(
        token,
        repository,
        input.stackOn,
      );

      return {
        target: { kind: "new", stackedOn },
        baseBranch: stackedOn.headBranch,
        branch: newBranch,
        rewritable: true,
      };
    }

    return {
      target: { kind: "new", stackedOn: undefined },
      baseBranch: input.baseBranch ?? defaultBranch,
      branch: newBranch,
      rewritable: true,
    };
  }

  /**
   * Opens the pull request for a pushed branch, or names the existing one it updated, adding the
   * requested labels either way.
   *
   * Precondition: the plan's branch is pushed.
   *
   * @param task The Implement Change task.
   * @param sandbox The sandbox pi wrote the pull request's title and description files in.
   * @param token The requester's GitHub App user access token.
   * @param repository The pull request's repository.
   * @param plan The pull request target and its branches.
   * @param input The task's input, with the draft, labels and linked issue options.
   * @param summary pi's summary, the body when pi wrote no description file.
   * @param media The screenshots and recordings delivered with the task, which a new pull request's
   * body mentions.
   * @return The pull request, and what was opened or updated, written for the requester, noting
   * labels that couldn't be added.
   */
  private async publish(
    task: IncomingTask,
    sandbox: CodingSandbox,
    token: string,
    repository: RepositoryRef,
    { target, baseBranch, branch }: BranchPlan,
    { draft, labels, linkIssue }: ImplementChangeInput,
    summary: string,
    media: Media,
  ) {
    if (target.kind === "existing") {
      const { number, url } = target.pullRequest;
      const labelFailure = await this.label(token, repository, number, labels);

      return {
        text: `Updated ${url}${labelNote(labelFailure)}`,
        pullRequest: { number, url },
      };
    }

    const pullRequestFile = await sandbox.readJsonFile(
      PULL_REQUEST_FILE_PATH,
      pullRequestFileSchema,
    );

    const description = await sandbox.readTextFile(PULL_REQUEST_BODY_FILE_PATH);

    const opened = task.resumed
      ? await GitHubServices.findOpenPullRequest(token, repository, branch)
      : undefined;

    const { number, url } =
      opened ??
      (await GitHubServices.createPullRequest(token, repository, {
        title: pullRequestFile?.title ?? fallbackTitle(task.text),
        body: pullRequestBody(
          description ?? summary,
          target.stackedOn,
          linkIssue,
          media,
        ),
        head: branch,
        base: baseBranch,
        draft,
      }));

    const labelFailure = await this.label(token, repository, number, labels);

    return {
      text: `Opened ${draft ? "the draft " : ""}${url}${labelNote(labelFailure)}`,
      pullRequest: { number, url },
    };
  }

  private async label(
    token: string,
    repository: RepositoryRef,
    number: number,
    labels: string[],
  ) {
    if (labels.length === 0) {
      return undefined;
    }

    try {
      await GitHubServices.addLabels(token, repository, number, labels);

      return undefined;
    } catch (error) {
      // WARNING: the pull request already exists, so a labeling failure is reported rather than failing the task.
      return errorMessage(error);
    }
  }

  /**
   * Waits for a pull request's GitHub Actions runs, and has pi fix and push each failure until the
   * runs pass or `MAX_CI_FIX_ROUNDS` fixes were pushed.
   *
   * Precondition: the pull request's branch is pushed at `pushedSha`.
   *
   * Postcondition: every fix pi committed is pushed to the pull request's branch.
   *
   * @param task The task that opened the pull request.
   * @param sandbox The sandbox holding the pull request's checkout.
   * @param repository The pull request's repository.
   * @param pushedSha The commit the branch was pushed at.
   * @param prompt The prompt that opened pi's work, for the changes the requester steers the task
   * with between CI rounds, each pushed before CI is waited on again.
   * @return How CI ended, written for the requester.
   */
  public async monitorCi(
    task: IncomingTask,
    sandbox: CodingSandbox,
    repository: RepositoryRef,
    pushedSha: string,
    prompt: string,
  ): Promise<string> {
    const deadlineMs = Date.now() + CI_MONITOR_TIMEOUT_MS;
    let sha = pushedSha;

    for (let fixRounds = 0; ; fixRounds++) {
      sha = (await this.pushChanges(task, sandbox, prompt)) ?? sha;

      const commit = sha.slice(0, 7);
      const timeoutMs = Math.min(CI_TIMEOUT_MS, deadlineMs - Date.now());

      if (timeoutMs <= 0) {
        return `CI monitoring hit its ${CI_MONITOR_TIMEOUT_MS / 60_000}-minute limit before CI ran on fix ${fixRounds} (${commit}).`;
      }

      const outcome = await this.awaitCi(
        task,
        sandbox,
        { repository, sha, timeoutMs },
        fixRounds === 0
          ? `Waiting for CI on ${commit}`
          : `Pushed CI fix ${fixRounds} as ${commit}, waiting for CI`,
      );

      switch (outcome.status) {
        case "passed":
          return "CI passed.";

        case "noRuns":
          return "No GitHub Actions runs started for the pull request.";

        case "timedOut":
          return timeoutMs < CI_TIMEOUT_MS
            ? `CI monitoring hit its ${CI_MONITOR_TIMEOUT_MS / 60_000}-minute limit while CI on ${commit} was still running.`
            : `CI on ${commit} didn't finish within ${CI_TIMEOUT_MS / 60_000} minutes.`;

        case "failed":
          break;

        default: {
          const unhandled: never = outcome;

          return unhandled;
        }
      }

      const failedJobs = outcome.failures
        .map(({ workflow, job }) => `${workflow} / ${job}`)
        .join(", ");

      if (fixRounds === MAX_CI_FIX_ROUNDS) {
        return `CI is still failing after ${MAX_CI_FIX_ROUNDS} fixes: ${failedJobs}.`;
      }

      const attempt = `fix ${fixRounds + 1} of ${MAX_CI_FIX_ROUNDS}`;

      const fix = await task.step(
        `Fixing the CI failure in ${failedJobs} (${attempt})`,
        async (update) => {
          await TaskServices.writeCiLogs(sandbox, outcome.failures);

          const made = await this.code(
            task,
            sandbox,
            PiServices.ciFixPrompt(outcome.failures),
          );

          if (made.failure || made.commitCount === 0) await update.fail();

          return made;
        },
        { done: `Made ${attempt} for the CI failure in ${failedJobs}` },
      );

      if (fix.failure || fix.commitCount === 0) {
        return `CI failed on ${failedJobs}, and the fix ${fix.failure ? `failed: ${fix.failure}` : "made no changes"}.`;
      }

      sha = await sandbox.push(await task.credentials(githubOAuth));

      await TaskCheckpointCommands.savePushedSha(taskKey(task), sha);
    }
  }

  /**
   * Waits for the GitHub Actions runs on every pull request of a split change, bottom first, and
   * has pi fix the lowest failing one on its own branch and restack the branches above it, pushing
   * every branch whose head moved, until CI passes on each or `MAX_CI_FIX_ROUNDS` fixes were made.
   *
   * Precondition: each pull request's branch is pushed at its `pushedSha`.
   *
   * @param task The task that opened the pull requests.
   * @param sandbox The sandbox holding the split branches.
   * @param repository The pull requests' repository.
   * @param published The pull requests, in the order they merge.
   * @param prompt The prompt that opened pi's work, for the changes the requester steers the task
   * with between CI rounds.
   * @return How CI ended, written for the requester, and the pull requests as last pushed.
   */
  private async monitorSplitCi(
    task: IncomingTask,
    sandbox: CodingSandbox,
    repository: RepositoryRef,
    published: PublishedPullRequest[],
    prompt: string,
  ) {
    const deadlineMs = Date.now() + CI_MONITOR_TIMEOUT_MS;
    const outcomes = new Map<string, CiOutcome>();
    let current = published;

    for (let fixRounds = 0; ; fixRounds++) {
      current = await this.pushSplitChanges(task, sandbox, current, prompt);

      const failing = await this.findSplitCiFailure(
        task,
        sandbox,
        repository,
        current,
        {
          outcomes,
          deadlineMs,
        },
      );

      if (failing === undefined) {
        return { text: describeSplitCi(current, outcomes), published: current };
      }

      const { entry, failures } = failing;

      const failedJobs = failures
        .map(({ workflow, job }) => `${workflow} / ${job}`)
        .join(", ");

      if (fixRounds === MAX_CI_FIX_ROUNDS) {
        return {
          text: `CI is still failing on #${entry.number} after ${MAX_CI_FIX_ROUNDS} fixes: ${failedJobs}.`,
          published: current,
        };
      }

      const attempt = `fix ${fixRounds + 1} of ${MAX_CI_FIX_ROUNDS}`;

      const above = computeStackedAbove(current, entry.id).map(
        ({ branch }) => branch,
      );

      await sandbox.switchBranch(entry.branch, entry.baseBranch);

      const fix = await task.step(
        `Fixing the CI failure on #${entry.number} in ${failedJobs} (${attempt})`,
        async (update) => {
          await TaskServices.writeCiLogs(sandbox, failures);

          const made = await this.code(
            task,
            sandbox,
            PiServices.splitCiFixPrompt(failures, entry, above),
          );

          if (made.failure || made.commitCount === 0) await update.fail();

          return made;
        },
        {
          done: `Made ${attempt} for the CI failure on #${entry.number} in ${failedJobs}`,
        },
      );

      if (fix.failure || fix.commitCount === 0) {
        return {
          text: `CI failed on #${entry.number} in ${failedJobs}, and the fix ${fix.failure ? `failed: ${fix.failure}` : "made no changes"}.`,
          published: current,
        };
      }

      current = await this.pushMovedBranches(task, sandbox, current);
    }
  }

  private async findSplitCiFailure(
    task: IncomingTask,
    sandbox: CodingSandbox,
    repository: RepositoryRef,
    published: PublishedPullRequest[],
    {
      outcomes,
      deadlineMs,
    }: { outcomes: Map<string, CiOutcome>; deadlineMs: number },
  ) {
    for (const entry of published) {
      const timeoutMs = Math.min(CI_TIMEOUT_MS, deadlineMs - Date.now());
      const cached = outcomes.get(entry.pushedSha);

      if (cached === undefined && timeoutMs <= 0) return undefined;

      const outcome =
        cached ??
        (await this.awaitCi(
          task,
          sandbox,
          { repository, sha: entry.pushedSha, timeoutMs },
          `Waiting for CI on #${entry.number} at ${entry.pushedSha.slice(0, 7)}`,
        ));

      outcomes.set(entry.pushedSha, outcome);

      if (outcome.status === "failed")
        return { entry, failures: outcome.failures };
    }

    return undefined;
  }

  private async awaitCi(
    task: IncomingTask,
    sandbox: CodingSandbox,
    {
      repository,
      sha,
      timeoutMs,
    }: { repository: RepositoryRef; sha: string; timeoutMs: number },
    activity: string,
  ) {
    const commit = sha.slice(0, 7);

    return task.step(activity, async (update) => {
      await sandbox.keepAlive(SANDBOX_TIMEOUT_MS);

      const waited = await GitHubServices.waitForCi(
        await task.credentials(githubOAuth),
        repository,
        sha,
        {
          signal: task.signal,
          timeoutMs,
          onProgress: this.constructCiReporter(update, commit),
        },
      );

      await this.settleCiWait(update, waited, commit);

      return waited;
    });
  }

  private constructCiReporter(update: TaskUpdate, commit: string) {
    let reported = "";

    return async (progress: CiProgress) => {
      const description = describeCiProgress(progress, commit);

      if (description === reported) return;

      reported = description;
      await update.update(description);
    };
  }

  private async settleCiWait(
    update: TaskUpdate,
    outcome: CiOutcome,
    commit: string,
  ) {
    switch (outcome.status) {
      case "passed":
        return update.complete(`CI passed on ${commit}`);

      case "noRuns":
        return update.complete(`No GitHub Actions runs started on ${commit}`);

      case "failed":
        return update.fail(`CI failed on ${commit}`);

      case "timedOut":
        return update.fail(`Stopped waiting for CI on ${commit}`);

      default: {
        const unhandled: never = outcome;

        return unhandled;
      }
    }
  }

  /**
   * Runs pi on a prompt in the task's sandbox, and each time pi stops to ask a question, relays it
   * to the requester and runs pi again in the same checkout with their answer, up to
   * `MAX_QUESTIONS` times.
   *
   * @param task The task pi works on, whose requester answers its questions.
   * @param sandbox The sandbox holding the task's checkout.
   * @param prompt What pi should do.
   * @return How pi's last run ended, counting the commits of every run, and failing it when pi
   * asked once more after its last question.
   */
  public async code(
    task: IncomingTask,
    sandbox: CodingSandbox,
    prompt: string,
  ): Promise<CodingRunResult> {
    let run = await this.codeSteered(task, sandbox, prompt);
    let { commitCount } = run;

    for (
      let asked = 1;
      run.question && !run.failure && asked <= MAX_QUESTIONS;
      asked++
    ) {
      const { question } = run;

      await sandbox.keepAlive(SANDBOX_TIMEOUT_MS);

      const answer = await this.ask(task, question.question);

      run = await this.codeSteered(
        task,
        sandbox,
        PiServices.answeredPrompt({
          prompt,
          question,
          answer,
          canAskAgain: asked < MAX_QUESTIONS,
          inSession: sandbox.keepsSession,
        }),
      );

      commitCount += run.commitCount;
    }

    const unanswered =
      run.question &&
      `It asked another question after its last one: ${run.question.question}`;

    await SessionBackupServices.save(task, sandbox);

    return { ...run, commitCount, failure: run.failure ?? unanswered };
  }

  private async codeSteered(
    task: IncomingTask,
    sandbox: CodingSandbox,
    prompt: string,
  ) {
    const steering = SteeringServices.find(task);
    const changes = (await steering?.takePending()) ?? [];

    const run = await sandbox.code({
      prompt: PiServices.withChanges(prompt, changes),
      steering,
      ...this.progressCallbacks(task),
    });

    await steering?.markApplied(changes);

    return run;
  }

  private async applyChanges(
    task: IncomingTask,
    sandbox: CodingSandbox,
    prompt: string,
  ): Promise<CodingRunResult | undefined> {
    const steering = SteeringServices.find(task);

    if (!(await steering?.hasPending()) || !steering?.claimRound()) {
      return undefined;
    }

    const changes = await steering.takePending();
    const counted = countChanges(changes);

    const run = await task.step(
      `Applying the requester's ${counted}`,
      () =>
        this.code(
          task,
          sandbox,
          PiServices.steeredPrompt({
            prompt,
            changes: sandbox.keepsSession ? changes : steering.changes,
            inSession: sandbox.keepsSession,
          }),
        ),
      { done: `Applied the requester's ${counted}` },
    );

    await steering.markApplied(changes);

    return run;
  }

  private async applyPendingChanges(
    task: IncomingTask,
    sandbox: CodingSandbox,
    prompt: string,
  ) {
    const runs: CodingRunResult[] = [];

    for (
      let run = await this.applyChanges(task, sandbox, prompt);
      run;
      run = await this.applyChanges(task, sandbox, prompt)
    ) {
      if (run.failure) {
        throw new Error(
          `The run applying the requester's changes failed: ${run.failure}`,
        );
      }

      runs.push(run);
    }

    return runs;
  }

  private async pushChanges(
    task: IncomingTask,
    sandbox: CodingSandbox,
    prompt: string,
  ) {
    const runs = await this.applyPendingChanges(task, sandbox, prompt);

    if (runs.every(({ commitCount }) => commitCount === 0)) return undefined;

    const sha = await sandbox.push(await task.credentials(githubOAuth));

    await TaskCheckpointCommands.savePushedSha(taskKey(task), sha);

    return sha;
  }

  private async judge(
    task: IncomingTask,
    sandbox: CodingSandbox,
    rows: LedgerRow[],
  ): Promise<JudgedChange> {
    await TaskServices.writeLedger(sandbox, rows);

    const { acceptance, review } = await sandbox.review({
      prompt: PiServices.acceptancePrompt(),
      ...this.progressCallbacks(task),
    });

    task.signal.throwIfAborted();

    return {
      rows: judgedRows(rows, acceptance),
      comments: review?.comments ?? [],
    };
  }

  private async ask(task: IncomingTask, question: string) {
    const reply = await task.step(
      "Waiting for an answer to the coding agent's question",
      async (update) => {
        const answer = await task.sendWithDefault(
          `The coding agent has a question before it goes on:\n\n${question}\n\n` +
            `Reply with your answer. Without one within ${QUESTION_REPLY_TIMEOUT_MS / 60_000} ` +
            "minutes, it goes on with the assumption it thinks is safest and says which in its result.",
          QUESTION_REPLY_TIMEOUT_MS,
          undefined,
          { signal: task.signal },
        );

        if (answer === undefined) {
          await update.complete(
            "No answer came, so the coding agent goes on with the assumption it thinks is safest",
          );
        }

        return answer;
      },
      { done: "Got an answer to the coding agent's question" },
    );

    return reply?.text;
  }

  private progressCallbacks(task: IncomingTask) {
    let posted: Promise<unknown> = Promise.resolve();

    return {
      signal: task.signal,
      onUpdate: (text: string, options: TaskUpdateOptions) => {
        // WARNING: a tool call's settled revision must post after its working one, so updates are chained.
        posted = posted
          .then(() => task.update(text, options))
          .catch(() => undefined);
      },
      onCostCents: (costCents: number) => task.incrementCost(costCents),
      onEvent: (event: PiEvent) => TraceServices.record(task, { pi: event }),
    };
  }

  private async refreshSnapshot(
    task: IncomingTask,
    sandbox: CodingSandbox,
    repositoryId: number,
  ) {
    try {
      const snapshotId = await sandbox.snapshot({
        keepsCheckout: task.scheduleId === undefined,
      });

      await RepoSnapshotServices.replace(
        task.principal,
        repositoryId,
        snapshotId,
        sandbox.template,
      );
    } catch (error) {
      // WARNING: a failed snapshot only costs the next task its warm start, so it never fails this task.
      console.error(`Couldn't snapshot ${task.id}:`, error);
    }
  }
}

export const RunServices = new Services();
