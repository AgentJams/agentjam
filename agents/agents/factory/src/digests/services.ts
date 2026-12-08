import { errorMessage } from "@agentjam/lib-errors";
import { WorkspaceCommands } from "@agentjam/lib-harness";
import { truncate } from "@agentjam/lib-utils";
import type { IncomingTask, LabeledContent } from "@agentjam/sdk";
import { IncidentCommands } from "../incidents/commands.js";
import { DIGEST_SANDBOX_TAGS } from "../sandbox/constants.js";
import { SandboxServices } from "../sandbox/services.js";
import { DigestCommands } from "./commands.js";
import {
  CHART_TIMEOUT_MS,
  DAY_MS,
  DIGEST_CHART_FILE,
  DIGEST_CHART_NAME,
  DIGEST_CHART_TITLE,
  DIGEST_HISTORY_DAYS,
  DIGEST_METRIC_FILE,
  MAX_CHART_FAILURE_CHARS,
} from "./constants.js";
import type { DigestChart, DigestInput, DigestPeriod } from "./types.js";
import {
  changedGroups,
  digestChart,
  digestMarkdown,
  digestPeriod,
  digestReport,
  groupIncidents,
  groupsToStore,
  trendCounts,
  trendCsv,
} from "./utils.js";

class Services {
  /**
   * Writes the reliability digest of a requester's repository from the incidents the factory
   * holds: the problems that recur, grouped by fingerprint, the alerts that keep firing without
   * leading to a fix, and how the period compares with the one before it, with a chart drawn by
   * `obs chart` in the evidence sandbox. It reports only what changed since the digest before.
   *
   * Postcondition: what the digest found is stored for the next digest to compare with, no model
   * is called and no coder task is started, and a sandbox is opened only when there is something
   * to chart, and is closed and billed.
   *
   * @param task A run of Reliability Digest.
   * @param input The repository, and how many days the first digest covers.
   * @return `digest.md`, and `incidents.png` when a chart was drawn.
   */
  public async write(
    task: IncomingTask,
    { repository, days }: DigestInput,
  ): Promise<LabeledContent[]> {
    const scope = { principal: task.principal, repository };
    const now = new Date();
    const previous = await DigestCommands.find(scope);
    const period = digestPeriod(now, previous?.digestedAt, days);

    const incidents = await task.step(
      `Reading ${repository}'s incidents`,
      () =>
        IncidentCommands.listUpdatedSince(
          scope.principal,
          repository,
          new Date(now.getTime() - DIGEST_HISTORY_DAYS * DAY_MS),
        ),
      { done: `Read ${repository}'s incidents` },
    );

    const groups = groupIncidents(incidents);
    const kept = previous?.groups ?? [];
    const csv = trendCsv(incidents, period);

    const chart =
      csv === undefined ? undefined : await this.chart(task, csv, period);

    await DigestCommands.save(scope, now, groupsToStore(groups, kept));

    return [
      digestReport(
        digestMarkdown(
          {
            repository,
            period,
            first: previous === null,
            recurring: changedGroups(groups, kept, "recurring"),
            noisy: changedGroups(groups, kept, "noisy"),
            trends: trendCounts(incidents, period),
          },
          chart?.note,
        ),
      ),
      ...(chart?.image === undefined ? [] : [digestChart(chart.image)]),
    ];
  }

  private async chart(
    task: IncomingTask,
    csv: string,
    { from, sincePrevious }: DigestPeriod,
  ): Promise<DigestChart> {
    if (!WorkspaceCommands.isConfigured()) {
      return {
        image: undefined,
        note: "No chart was drawn, since this factory agent isn't configured with the evidence sandbox.",
      };
    }

    const { workspace } = await SandboxServices.forTask(task, undefined, {
      tags: DIGEST_SANDBOX_TAGS,
    });

    const mark = `${from.toISOString()}=${sincePrevious ? "previous digest" : "period start"}`;

    try {
      await SandboxServices.writeFile(workspace, DIGEST_METRIC_FILE, csv);

      // INVARIANT: the command is built from constants and a date alone, so nothing an incident says
      // reaches the sandbox's shell.
      const { exitCode, output } = await task.step(
        "Drawing the incidents chart",
        async (update) => {
          const drawn = await SandboxServices.run(
            workspace,
            `obs chart --metric ${DIGEST_METRIC_FILE} --title "${DIGEST_CHART_TITLE}" --mark "${mark}" --out ${DIGEST_CHART_FILE}`,
            CHART_TIMEOUT_MS,
            task.signal,
          );

          if (drawn.exitCode !== 0) await update.fail();

          return drawn;
        },
        { done: "Drew the incidents chart" },
      );

      if (exitCode !== 0) {
        return {
          image: undefined,
          note: `No chart was drawn, since obs chart failed: ${truncate(output.trim(), MAX_CHART_FAILURE_CHARS)}`,
        };
      }

      return {
        image: await WorkspaceCommands.readBytes(
          workspace.sandbox,
          SandboxServices.projectPath(DIGEST_CHART_FILE),
        ),
        note:
          `${DIGEST_CHART_NAME} shows each trend per day over this period and the period before it, ` +
          "with a line where this period starts.",
      };
    } catch (error) {
      task.signal.throwIfAborted();

      return {
        image: undefined,
        note: `No chart was drawn: ${errorMessage(error)}`,
      };
    } finally {
      await SandboxServices.release(workspace, task);
    }
  }
}

export const DigestServices = new Services();
