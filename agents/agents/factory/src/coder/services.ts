import { ACCEPTANCE_FILE, acceptanceSchema } from "@agentjam/lib-harness";
import type {
  Agent,
  Artifact,
  IncomingTask,
  OutgoingTask,
} from "@agentjam/sdk";
import {
  ANSWER_FILE_NAME,
  CODER_AGENT_NAME,
  EXPLORE_REPOSITORY_SKILL_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  INVESTIGATE_SKILL_NAME,
  INVESTIGATION_ARTIFACT_KEY,
  INVESTIGATION_FILE_NAME,
  INVESTIGATION_REPORT_ARTIFACT_KEY,
  INVESTIGATION_REPORT_FILE_NAME,
  PLAN_CHANGE_SKILL_NAME,
  PLAN_FILE_NAME,
  PLAN_REPORT_FILE_NAME,
  PULL_REQUEST_ARTIFACT_KEY,
  REVIEW_ARTIFACT_KEY,
  REVIEW_PULL_REQUEST_SKILL_NAME,
} from "./constants.js";
import {
  changePlanSchema,
  investigationSchema,
  type CoderHandoff,
  type CoderInvestigation,
  type CoderPlan,
  type CoderProposal,
  type CoderPullRequest,
  type CoderReview,
  type ExploreRepositoryInput,
  type ImplementChangeInput,
  type InvestigateInput,
  type PlanChangeInput,
  type ReviewPullRequestInput,
} from "./types.js";
import { artifactName, findPullRequestUrl, readArtifact } from "./utils.js";

class Services {
  /**
   * Has the coder agent investigate a question about a repository in its sandbox, without changing it.
   *
   * Postcondition: the coder task's charges reach `task` through the relay, and it's canceled if `task` is.
   *
   * @param agent The connected factory agent, which proposes the coder task.
   * @param task The task the investigation is part of.
   * @param input The repository, and the branch or pull request to investigate.
   * @param text The question to answer and the evidence to answer it from.
   * @param handoff The files to attach, such as `evidence.zip`, and the coder task's id and the tasks an
   * earlier attempt delegated, so a resumed attempt follows the coder task it already started.
   * @return The coder agent's structured `investigation.json`, its `investigation.md` report, and the
   * coder task's id, which Implement Change continues from.
   * @throws If the coder agent declines or fails the task, or delivers no valid `investigation.json`.
   */
  public async investigate(
    agent: Agent,
    task: IncomingTask,
    input: InvestigateInput,
    text: string,
    handoff: CoderHandoff = {},
  ): Promise<CoderInvestigation> {
    const coderTask = await this.delegate(
      agent,
      task,
      { skill: INVESTIGATE_SKILL_NAME, input, text },
      handoff,
    );

    const artifacts = await coderTask.result();

    const investigationArtifact = this.find(
      artifacts,
      INVESTIGATION_FILE_NAME,
      INVESTIGATION_ARTIFACT_KEY,
    );

    if (investigationArtifact === undefined) {
      throw new Error(
        `${CODER_AGENT_NAME} finished its investigation without ${INVESTIGATION_FILE_NAME}`,
      );
    }

    const investigation = investigationSchema.parse(
      JSON.parse(await readArtifact(investigationArtifact)),
    );

    const reportArtifact = this.find(
      artifacts,
      INVESTIGATION_REPORT_FILE_NAME,
      INVESTIGATION_REPORT_ARTIFACT_KEY,
    );

    return {
      investigation,
      taskId: coderTask.id,
      report:
        reportArtifact === undefined
          ? investigation.rootCause
          : await readArtifact(reportArtifact),
    };
  }

  public async implementChange(
    agent: Agent,
    task: IncomingTask,
    input: ImplementChangeInput,
    text: string,
    handoff: CoderHandoff = {},
  ): Promise<CoderPullRequest> {
    const coderTask = await this.delegate(
      agent,
      task,
      { skill: IMPLEMENT_CHANGE_SKILL_NAME, input, text },
      handoff,
    );

    const artifacts = await coderTask.result();

    const reportArtifact =
      artifacts.find(({ key }) => key === PULL_REQUEST_ARTIFACT_KEY) ??
      artifacts.find(({ type }) => type === "text");

    const report =
      reportArtifact === undefined
        ? `${CODER_AGENT_NAME} finished without a report.`
        : await readArtifact(reportArtifact);

    return { report, ...findPullRequestUrl(report) };
  }

  public async planChange(
    agent: Agent,
    task: IncomingTask,
    input: PlanChangeInput,
    text: string,
    handoff: CoderHandoff = {},
  ): Promise<CoderPlan> {
    const coderTask = await this.delegate(
      agent,
      task,
      { skill: PLAN_CHANGE_SKILL_NAME, input, text },
      handoff,
    );

    const artifacts = await coderTask.result();
    const planArtifact = this.find(artifacts, PLAN_FILE_NAME);

    if (planArtifact === undefined) {
      throw new Error(
        `${CODER_AGENT_NAME} finished its plan without ${PLAN_FILE_NAME}`,
      );
    }

    const plan = changePlanSchema.parse(
      JSON.parse(await readArtifact(planArtifact)),
    );

    const reportArtifact = this.find(artifacts, PLAN_REPORT_FILE_NAME);

    return {
      plan,
      report:
        reportArtifact === undefined
          ? plan.summary
          : await readArtifact(reportArtifact),
    };
  }

  public async exploreRepository(
    agent: Agent,
    task: IncomingTask,
    input: ExploreRepositoryInput,
    text: string,
    handoff: CoderHandoff = {},
  ): Promise<string> {
    const coderTask = await this.delegate(
      agent,
      task,
      { skill: EXPLORE_REPOSITORY_SKILL_NAME, input, text },
      handoff,
    );

    const answerArtifact = this.find(
      await coderTask.result(),
      ANSWER_FILE_NAME,
    );

    if (answerArtifact === undefined) {
      throw new Error(
        `${CODER_AGENT_NAME} finished without ${ANSWER_FILE_NAME}`,
      );
    }

    return readArtifact(answerArtifact);
  }

  /**
   * Has the coder agent review a pull request. With a `ledger.json` attached, the review also judges
   * the pull request against each of its rows and delivers `acceptance.json`.
   *
   * @param agent The connected factory agent, which proposes the coder task.
   * @param task The task the review is part of.
   * @param input The repository and the pull request's number.
   * @param text What to review the pull request for.
   * @param handoff The files to attach, such as `ledger.json`, and how a resumed attempt finds the coder task again.
   * @return The coder agent's review, and how the pull request stood against each row when it judged them.
   * @throws If the coder agent declines or fails the task.
   */
  public async reviewPullRequest(
    agent: Agent,
    task: IncomingTask,
    input: ReviewPullRequestInput,
    text: string,
    handoff: CoderHandoff = {},
  ): Promise<CoderReview> {
    const coderTask = await this.delegate(
      agent,
      task,
      { skill: REVIEW_PULL_REQUEST_SKILL_NAME, input, text },
      handoff,
    );

    const artifacts = await coderTask.result();
    const acceptanceArtifact = this.find(artifacts, ACCEPTANCE_FILE);

    const reportArtifact =
      artifacts.find(({ key }) => key === REVIEW_ARTIFACT_KEY) ??
      artifacts.find(
        (artifact) =>
          artifact.type === "text" && artifact !== acceptanceArtifact,
      );

    const acceptance =
      acceptanceArtifact === undefined
        ? undefined
        : acceptanceSchema.safeParse(
            JSON.parse(await readArtifact(acceptanceArtifact)),
          ).data;

    return {
      acceptance,
      report:
        reportArtifact === undefined
          ? `${CODER_AGENT_NAME} finished its review without a report.`
          : await readArtifact(reportArtifact),
    };
  }

  private find(artifacts: Artifact[], name: string, key?: string) {
    return artifacts.find(
      (artifact) =>
        (key !== undefined && artifact.key === key) ||
        artifactName(artifact) === name,
    );
  }

  private async delegate(
    agent: Agent,
    task: IncomingTask,
    { skill, input, text }: CoderProposal,
    { attachments, delegation }: CoderHandoff,
  ): Promise<OutgoingTask> {
    const collected = delegation?.collected.find(
      ({ id, to }) =>
        id === delegation.idempotencyKey && to === CODER_AGENT_NAME,
    );

    return (
      collected ??
      agent.propose(CODER_AGENT_NAME, text, {
        skill,
        input,
        signal: task.signal,
        idempotencyKey: delegation?.idempotencyKey,
        ...(attachments === undefined || attachments.length === 0
          ? {}
          : { attachments }),
      })
    );
  }
}

export const CoderServices = new Services();
