import {
  defineTrigger,
  type TriggerActivation,
  type TriggerContext,
  type TriggerEvent,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { atlassianOAuth } from "../connections/constants.js";
import { JiraCommands, JiraWatchCommands } from "./commands.js";
import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  MAX_EVENT_SUMMARY_CHARS,
  MAX_SEARCH_PAGES,
  POLL_OVERLAP_MINUTES,
} from "./constants.js";
import {
  assignedJiraIssueEventSchema,
  jiraTriggerConfigSchema,
  type AssignedJiraIssueEvent,
  type JiraAssignment,
  type JiraHistory,
  type JiraSearchIssue,
  type JiraSite,
  type JiraTriggerConfig,
} from "./types.js";
import {
  assignedJiraIssueEventId,
  isWorkAssignment,
  quoteJql,
} from "./utils.js";

class Services {
  private readonly cloudIds = new Map<string, string>();

  public assignedIssueTrigger() {
    return defineTrigger({
      description:
        "An issue of a Jira project is assigned to a user, or labeled with a label",
      config: jiraTriggerConfigSchema,
      event: assignedJiraIssueEventSchema,
      onScheduleActive: (schedule, context) =>
        this.watchAssignedIssues(schedule, context),
    });
  }

  /**
   * Watches a trigger schedule's Jira project, firing an event each time an issue is assigned to the configured
   * user or labeled with the configured label after the schedule started. It's the `onScheduleActive` of the
   * Jira `issue_assigned` trigger, so it runs again whenever a session takes over the schedule.
   *
   * Precondition: the requester connected their Atlassian account for the schedule, which the relay
   * guarantees before it activates a trigger.
   *
   * Postcondition: the schedule's watermark only moves past a poll once every assignment it found was fired, and
   * each poll looks back a little before the watermark, firing the same ids again, which the relay ignores.
   *
   * @param schedule The trigger schedule, whose config the trigger's config schema validated.
   * @param context Fires the schedule's events and reads its Atlassian token.
   * @return How to stop polling.
   */
  public async watchAssignedIssues(
    schedule: TriggerSchedule<JiraTriggerConfig>,
    { fire, credentials }: TriggerContext<AssignedJiraIssueEvent>,
  ): Promise<TriggerActivation> {
    const { config } = schedule;

    const watch = await JiraWatchCommands.open(
      schedule.id,
      config.site,
      new Date(),
    );

    const intervalMs =
      (config.pollIntervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES) * 60_000;

    let checkedAt = watch.checkedAt;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;

    const poll = async () => {
      const startedAt = new Date();
      const token = await credentials(atlassianOAuth);
      const site = await this.resolveSite(token, config.site);

      const from = new Date(
        Math.max(
          watch.since.getTime(),
          checkedAt.getTime() - POLL_OVERLAP_MINUTES * 60_000,
        ),
      );

      const events = await this.assignmentsBetween(
        token,
        site,
        config,
        from,
        startedAt,
      );

      for (const event of events) {
        await fire(event);
      }

      checkedAt = startedAt;
      await JiraWatchCommands.check(schedule.id, startedAt);
    };

    const pollRepeatedly = async () => {
      await poll().catch((error: unknown) =>
        console.error(
          `Couldn't check ${config.site}'s ${config.project} project for assigned issues`,
          error,
        ),
      );

      if (!stopped) {
        timer = setTimeout(() => void pollRepeatedly(), intervalMs);
      }
    };

    void pollRepeatedly();

    return {
      stop: () => {
        stopped = true;
        clearTimeout(timer);
      },
    };
  }

  public async resolveSite(token: string, site: string): Promise<JiraSite> {
    const cached = this.cloudIds.get(site);

    if (cached !== undefined) {
      return { site, cloudId: cached };
    }

    const resources = await JiraCommands.listAccessibleResources(token);
    const resource = resources.find(({ url }) => new URL(url).host === site);

    if (resource === undefined) {
      throw new Error(
        `The connected Atlassian account wasn't granted ${site}. Reconnect it and pick that site.`,
      );
    }

    this.cloudIds.set(site, resource.id);

    return { site, cloudId: resource.id };
  }

  public loadIssue(token: string, { cloudId }: JiraSite, key: string) {
    return JiraCommands.getIssue(token, cloudId, key);
  }

  public async comment(
    token: string,
    { cloudId }: JiraSite,
    key: string,
    body: string,
  ) {
    await JiraCommands.addComment(token, cloudId, key, body);
  }

  public async transition(
    token: string,
    { cloudId }: JiraSite,
    key: string,
    status: string,
  ) {
    const transitions = await JiraCommands.listTransitions(token, cloudId, key);
    const wanted = status.toLowerCase();

    const transition = transitions.find(
      ({ name, to }) =>
        to.name.toLowerCase() === wanted || name.toLowerCase() === wanted,
    );

    if (transition === undefined) {
      throw new Error(`${key} has no transition to "${status}"`);
    }

    await JiraCommands.transitionIssue(token, cloudId, key, transition.id);
  }

  private async assignmentsBetween(
    token: string,
    site: JiraSite,
    config: JiraTriggerConfig,
    from: Date,
    until: Date,
  ) {
    const lookbackMinutes =
      Math.ceil((until.getTime() - from.getTime()) / 60_000) + 1;

    const jql =
      `project = ${quoteJql(config.project)} AND updated >= -${lookbackMinutes}m AND ` +
      `(${this.assignmentClauses(config).join(" OR ")}) ORDER BY updated ASC`;

    const assignments: JiraAssignment[] = [];
    let nextPageToken: string | undefined;

    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const answer = await JiraCommands.searchIssues(
        token,
        site.cloudId,
        jql,
        nextPageToken,
      );

      for (const issue of answer.issues) {
        const histories = issue.changelog?.histories ?? [];

        assignments.push(
          ...histories
            .filter((history) => new Date(history.created) > from)
            .filter((history) => isWorkAssignment(history, config))
            .map((history) => ({ issue, history })),
        );
      }

      nextPageToken = answer.nextPageToken;

      if (nextPageToken === undefined) {
        break;
      }
    }

    return assignments
      .toSorted(
        (a, b) =>
          new Date(a.history.created).getTime() -
          new Date(b.history.created).getTime(),
      )
      .map(({ issue, history }) =>
        this.assignmentEvent(site.site, issue, history),
      );
  }

  private assignmentClauses({ label, assigneeAccountId }: JiraTriggerConfig) {
    return [
      ...(label === undefined ? [] : [`labels = ${quoteJql(label)}`]),
      ...(assigneeAccountId === undefined
        ? []
        : [`assignee = ${quoteJql(assigneeAccountId)}`]),
    ];
  }

  private assignmentEvent(
    site: string,
    { key, fields }: JiraSearchIssue,
    { id }: JiraHistory,
  ): TriggerEvent<AssignedJiraIssueEvent> {
    return {
      id: assignedJiraIssueEventId({ site, key, historyId: id }),
      summary: `${key} was assigned: ${fields.summary}`.slice(
        0,
        MAX_EVENT_SUMMARY_CHARS,
      ),
      data: { site, key },
    };
  }
}

export const JiraServices = new Services();
