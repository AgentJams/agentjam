import { errorMessage } from "@agentjam/lib-errors";
import type { Agent, IncomingTask, LabeledContent } from "@agentjam/sdk";
import { githubOAuth } from "../connections/constants.js";
import { GitHubServices } from "../github/services.js";
import { IncidentServices } from "../incidents/services.js";
import type { IncidentRecord } from "../incidents/types.js";
import { LogServices } from "../logs/services.js";
import type { LogAdapter, LogSearch } from "../logs/types.js";
import { pullLogs } from "../logs/utils.js";
import {
  DAY_MS,
  MAX_RECOUNT_LOG_PAGES,
  MAX_VERIFIED_INCIDENTS,
  MINUTE_MS,
} from "./constants.js";
import type {
  ErrorSignature,
  Recount,
  Verification,
  VerifyFixInput,
} from "./types.js";
import {
  hasFingerprint,
  verificationMarkdown,
  verificationReport,
} from "./utils.js";

class Services {
  /**
   * Checks whether the factory's fixes held. For each incident with a fix, it reads the pull
   * request's state from GitHub, which is how a merge is learnt of, and once the fix is merged and
   * has reached production, looks for the error again: a new report of the incident, and, in the
   * logs the input chose, logs whose stack trace has the incident's fingerprint. An incident whose
   * error came back is marked `recurred`, so the next report of it is investigated anew, and one
   * that stayed quiet for the watch period is marked `verified`.
   *
   * Precondition: the task's skill connects GitHub and delegates to the Search Logs skill of the
   * logs the input chose.
   *
   * Postcondition: at most `MAX_VERIFIED_INCIDENTS` fixes are checked, the oldest first.
   *
   * @param task The Verify Fix task, or a run of its schedule.
   * @param agent The connected factory agent, which proposes the log search tasks.
   * @param input The repository, the one incident to verify if any, the logs, and how long to watch.
   * @return `verification.md`.
   */
  public async verifyFixes(
    task: IncomingTask,
    agent: Agent,
    input: VerifyFixInput,
  ): Promise<LabeledContent[]> {
    const token = await task.credentials(githubOAuth);

    const incidents =
      input.incident === undefined
        ? await IncidentServices.listFixed(task, input.repository)
        : [await IncidentServices.find(task, input.repository, input.incident)];

    const logs =
      input.logs === undefined
        ? undefined
        : LogServices.delegatedAdapters(agent, task, input.logs)[
            input.logs.provider
          ];

    const verifications: Verification[] = [];

    for (const incident of incidents.slice(0, MAX_VERIFIED_INCIDENTS)) {
      task.signal.throwIfAborted();

      verifications.push(
        await task.step(
          `Checking the fix of "${incident.title}"`,
          () => this.verify(task, token, logs, input, incident, new Date()),
          { done: `Checked the fix of "${incident.title}"` },
        ),
      );
    }

    return [
      verificationReport(
        verificationMarkdown(
          input.repository,
          verifications,
          incidents.length - verifications.length,
        ),
      ),
    ];
  }

  private async verify(
    task: IncomingTask,
    token: string,
    logs: LogAdapter | undefined,
    { watchDays, settleMinutes }: VerifyFixInput,
    incident: IncidentRecord,
    now: Date,
  ): Promise<Verification> {
    if (incident.status !== "fixed" || incident.pullRequestUrl === undefined) {
      return {
        incident,
        verdict: "skipped",
        notes: [
          `The incident is ${incident.status}, so it has no fix being watched.`,
        ],
      };
    }

    const pullRequest = await GitHubServices.loadPullRequest(
      token,
      incident.pullRequestUrl,
    );

    if (pullRequest.merged_at === null) {
      return pullRequest.state === "open"
        ? {
            incident,
            verdict: "waiting",
            notes: ["The pull request is still open."],
          }
        : {
            incident: await IncidentServices.abandonFix(incident),
            verdict: "abandoned",
            notes: [
              `${incident.pullRequestUrl} was closed without merging, so the incident is unfixed again.`,
            ],
          };
    }

    const mergedAt = new Date(pullRequest.merged_at);
    const merged = await IncidentServices.record(incident, { mergedAt });
    const since = new Date(mergedAt.getTime() + settleMinutes * MINUTE_MS);
    const mergedNote = `The fix merged at ${mergedAt.toISOString()}.`;

    if (now <= since) {
      return {
        incident: merged,
        verdict: "settling",
        notes: [
          mergedNote,
          `Errors count against it from ${since.toISOString()}, once it has reached production.`,
        ],
      };
    }

    const sightings = [
      ...this.reportedSince(merged, since),
      ...(await this.loggedSince(task, logs, merged, since, now)),
    ];

    const recurred = sightings.some(({ seen }) => seen);
    const notes = [mergedNote, ...sightings.map(({ note }) => note)];

    if (recurred) {
      return {
        incident: await IncidentServices.record(merged, {
          status: "recurred",
          recurredAt: now,
        }),
        verdict: "recurred",
        notes: [...notes, await this.reopenIssue(token, merged, notes)],
      };
    }

    const watchedUntil = new Date(mergedAt.getTime() + watchDays * DAY_MS);

    return now >= watchedUntil
      ? {
          incident: await IncidentServices.record(merged, {
            status: "verified",
            verifiedAt: now,
          }),
          verdict: "verified",
          notes: [
            ...notes,
            `It stayed quiet for the ${watchDays} days it was watched.`,
          ],
        }
      : {
          incident: merged,
          verdict: "holding",
          notes: [
            ...notes,
            `It is watched until ${watchedUntil.toISOString()}.`,
          ],
        };
  }

  private reportedSince({ lastReportedAt }: IncidentRecord, since: Date) {
    const seen = lastReportedAt !== undefined && lastReportedAt > since;

    return [
      {
        seen,
        note: seen
          ? `The incident was reported again at ${lastReportedAt.toISOString()}, after the fix reached production.`
          : "No report of the incident has reached the factory since the fix.",
      },
    ];
  }

  /**
   * Counts the logs since a fix that carry the incident's fingerprint.
   *
   * Postcondition: a search that fails is noted rather than thrown, since the reports still tell
   * whether the fix held.
   *
   * @param task The task, whose signal stops the search.
   * @param logs The logs the input chose, if any.
   * @param incident The incident, with the fingerprint of its stack trace when it had one.
   * @param since When the fix reached production.
   * @param now The end of the range searched.
   * @return Whether the error was logged again, with what to say of it, or nothing when no logs were chosen.
   */
  private async loggedSince(
    task: IncomingTask,
    logs: LogAdapter | undefined,
    incident: IncidentRecord,
    since: Date,
    now: Date,
  ) {
    if (logs === undefined) {
      return [];
    }

    if (incident.fingerprint === undefined) {
      return [
        {
          seen: false,
          note: "The incident has no stack trace fingerprint, so its error can't be told apart in the logs.",
        },
      ];
    }

    try {
      const { count, complete } = await this.recount(
        task,
        logs,
        { fingerprint: incident.fingerprint, errorType: incident.errorType },
        { from: since, to: now },
      );

      return [
        {
          seen: count > 0,
          note:
            `${count} ${count === 1 ? "log" : "logs"} since the fix ${count === 1 ? "carries" : "carry"} the ` +
            `incident's fingerprint ${incident.fingerprint}` +
            (complete
              ? "."
              : ", among the newest logs read. The search matched more logs than one run reads."),
        },
      ];
    } catch (error) {
      task.signal.throwIfAborted();

      return [
        {
          seen: false,
          note: `The logs couldn't be searched: ${errorMessage(error)}`,
        },
      ];
    }
  }

  private async recount(
    task: IncomingTask,
    logs: LogAdapter,
    { fingerprint, errorType }: ErrorSignature,
    range: Pick<LogSearch, "from" | "to">,
  ): Promise<Recount> {
    // INVARIANT: the logs are narrowed by the error's type, which every provider's search takes as
    // plain text, and then counted by fingerprint, so another bug raising the same type isn't counted.
    const { records, complete } = await pullLogs(
      logs,
      { query: errorType, ...range },
      task.signal,
      MAX_RECOUNT_LOG_PAGES,
    );

    return {
      count: records.filter((record) => hasFingerprint(record, fingerprint))
        .length,
      complete,
    };
  }

  private async reopenIssue(
    token: string,
    { issueUrl, pullRequestUrl }: IncidentRecord,
    notes: string[],
  ) {
    if (issueUrl === undefined) {
      return "The incident is marked recurred, so its next report is investigated anew.";
    }

    try {
      await GitHubServices.reopenIssue(
        token,
        issueUrl,
        `The factory found this problem again after its fix, ${pullRequestUrl}.\n\n` +
          notes.map((note) => `- ${note}`).join("\n"),
      );

      return `${issueUrl} was reopened with what was found, and the incident's next report is investigated anew.`;
    } catch (error) {
      return `${issueUrl} couldn't be reopened: ${errorMessage(error)}`;
    }
  }
}

export const VerificationServices = new Services();
