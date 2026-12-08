import type { Workspace } from "@agentjam/lib-harness";
import { artifact, type IncomingTask } from "@agentjam/sdk";
import { SandboxServices, workbench } from "../sandbox/services.js";
import { ScopeServices } from "../scope/services.js";
import type { ProxyPolicy } from "../scope/types.js";
import { scopeOf } from "../scope/utils.js";
import { MonitorCommands } from "./commands.js";
import {
  CHANGES_FILE_NAME,
  CHANGES_REPORT_NAME,
  MONITOR_BUDGET,
  MONITOR_COMMAND,
  PREVIOUS_SNAPSHOT_FILE_NAME,
  SNAPSHOT_FILE_NAME,
} from "./constants.js";
import {
  surfaceChangesSchema,
  type SurfaceChanges,
  type SurfaceSnapshotRecord,
} from "./types.js";

class Services {
  /**
   * Runs a monitoring schedule once: maps the website and runs its header, TLS and cookie checks
   * from a sandbox held to it, and reports what changed since the schedule's previous run.
   *
   * No model takes part. The sandbox is pinned and enforced exactly as a test's is, and its proxy
   * forwards only reads, so a run can submit nothing. The first run of a schedule records the
   * surface and reports no change.
   *
   * Postcondition: `surface-changes.md`, `surface-changes.json` and `traffic.jsonl` are delivered,
   * and the run's snapshot replaces the schedule's previous one. When the run fails, the previous
   * snapshot stands.
   *
   * @param task One run of a monitoring schedule.
   * @param url The website the schedule was authorized to watch.
   * @return What changed since the previous run.
   * @throws {AgentDeclinedError} If the website can't be held to a public address any more.
   * @throws {Error} If the task isn't a schedule's run, the sandbox couldn't be held to the website,
   * or the website gave nothing to compare.
   */
  public async watch(task: IncomingTask, url: string): Promise<SurfaceChanges> {
    const { scheduleId } = task;

    if (scheduleId === undefined) {
      throw new Error(
        "The attack surface is only watched by a schedule's runs",
      );
    }

    const scope = await ScopeServices.pin(scopeOf(url));
    const previous = await MonitorCommands.find(scheduleId);

    return SandboxServices.within(
      task,
      { scope, logins: [], readOnly: true },
      ({ workspace, policy }) =>
        SandboxServices.audited(workspace, task, [], async () => {
          const { changes, snapshot } = await this.compare(
            task,
            workspace,
            policy,
            previous,
          );

          await MonitorCommands.save({
            scheduleId,
            principal: task.principal,
            origin: policy.origin,
            snapshot,
          });

          return changes;
        }),
    );
  }

  private async compare(
    task: IncomingTask,
    workspace: Workspace,
    { origin }: ProxyPolicy,
    previous: SurfaceSnapshotRecord | null,
  ) {
    // WARNING: a schedule's website can't change, but its snapshot is only compared when it is of
    // this origin, and `sec monitor` checks the same before it sends anything.
    const comparable = previous?.origin === origin ? previous : null;

    if (comparable !== null) {
      await workbench.writeFile(
        workspace,
        PREVIOUS_SNAPSHOT_FILE_NAME,
        comparable.snapshot,
      );
    }

    const { exitCode, output } = await task.step(
      `Mapping ${origin} and checking its headers, TLS and cookies, for at most ` +
        `${MONITOR_BUDGET.ceilingMs / 60_000} minutes`,
      () =>
        workbench.run(
          workspace,
          comparable === null
            ? MONITOR_COMMAND
            : `${MONITOR_COMMAND} --previous ${PREVIOUS_SNAPSHOT_FILE_NAME}`,
          MONITOR_BUDGET.ceilingMs,
          task.signal,
        ),
      { done: `Mapped ${origin} and checked its headers, TLS and cookies` },
    );

    const [snapshot, written, report] = await Promise.all(
      [SNAPSHOT_FILE_NAME, CHANGES_FILE_NAME, CHANGES_REPORT_NAME].map((name) =>
        workbench.readFile(workspace, name),
      ),
    );

    if (
      exitCode !== 0 ||
      snapshot === undefined ||
      written === undefined ||
      report === undefined
    ) {
      throw new Error(`The attack surface couldn't be compared: ${output}`);
    }

    const changes = surfaceChangesSchema.parse(JSON.parse(written));

    await task.deliver(
      artifact(report, {
        name: CHANGES_REPORT_NAME,
        mimeType: "text/markdown",
        key: "surface-changes",
      }),
    );

    await task.deliver(
      artifact(written, {
        name: CHANGES_FILE_NAME,
        mimeType: "application/json",
        key: "surface-changes-data",
      }),
    );

    return { changes, snapshot };
  }
}

export const MonitorServices = new Services();
