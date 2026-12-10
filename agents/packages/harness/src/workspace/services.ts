import { sandboxCostCents } from "@agentjam/lib-costs";
import { artifact, type IncomingTask, type RemoteFile } from "@agentjam/sdk";
import type { Sandbox, SandboxNetworkOpts } from "e2b";
import { posix } from "node:path";
import type { BilledTask } from "../clock/types.js";
import { DEFAULT_OUTPUT_LIMITS } from "../outputs/constants.js";
import { OutputServices } from "../outputs/services.js";
import type { OutputOptions, Outputs, OutputTask } from "../outputs/types.js";
import { outputsGuide } from "../outputs/utils.js";
import type { Skill } from "../skill/types.js";
import { skillFiles } from "../skill/utils.js";
import { TemplateServices } from "../template/services.js";
import type { BuiltTemplate } from "../template/types.js";
import { UploadServices } from "../uploads/services.js";
import type { WorkspaceUploadOptions } from "../uploads/types.js";
import { WorkspaceCommands } from "./commands.js";
import {
  ADOPT_MARGIN_SHARE,
  CLAIMED_FILE,
  KEEP_PAUSE_DELAY_MS,
  KEEPABLE_METADATA,
  MARKER_DIR,
  MIN_RESUMED_TIMEOUT_MS,
  OWNER_FILE,
  SWEEP_INTERVAL_MS,
} from "./constants.js";
import type {
  AdoptOptions,
  CommandOutcome,
  FileLabel,
  OpenOptions,
  ReleaseOptions,
  SandboxTask,
  TaskSandboxOptions,
  TaskWorkspace,
  WorkbenchSettings,
  Workspace,
  WorkspaceLayout,
} from "./types.js";
import { keptFile, runningSeconds } from "./utils.js";

/**
 * The kind of sandbox an agent's models work in: the template it is built from, its size, its
 * directories and how long it may run. Each agent creates its one workbench, opens a workspace on
 * it for every task, and closes the workspace when the task is done.
 */
export class Workbench {
  public readonly layout: WorkspaceLayout;

  constructor(private readonly settings: WorkbenchSettings) {
    this.layout = settings.layout;
  }

  public templateTag() {
    return TemplateServices.tag(this.settings.template);
  }

  public templateName() {
    return TemplateServices.name(this.settings.template);
  }

  public buildTemplate(): Promise<BuiltTemplate> {
    return TemplateServices.build(this.settings.template);
  }

  /**
   * Opens a new sandbox for a task, from the snapshot it names when that boots and from the template otherwise.
   *
   * INVARIANT: the caller must `close()` or `keep()` the workspace, which bills the sandbox's runtime. A sandbox
   * opened for a chain on a workbench that keeps sandboxes pauses rather than shuts down at its timeout.
   *
   * @param taskId The task the sandbox works on.
   *
   * @param network What the sandbox may reach, for as long as it lives. It's offline without it.
   *
   * @param options The chain a follow-up may adopt the sandbox in, the tags it carries, and the snapshot to boot.
   *
   * @return The workspace, with its project directory made.
   *
   * @throws {Error} If the template isn't built, or the project directory can't be made.
   */
  public async open(
    taskId: string,
    network?: SandboxNetworkOpts,
    { chain, tags = {}, snapshotId }: OpenOptions = {},
  ): Promise<Workspace> {
    const { envs, timeoutMs, keptForMs } = this.settings;
    const keepable = chain !== undefined && keptForMs !== undefined;
    const runningSince = Date.now();

    const metadata = keepable
      ? { taskId, ...tags, chain, ...this.keepableMetadata() }
      : { taskId, ...tags };

    const sandboxFor = [metadata, envs, timeoutMs, network, keepable] as const;

    const restored =
      snapshotId === undefined
        ? undefined
        : await WorkspaceCommands.restore(snapshotId, ...sandboxFor);

    const sandbox =
      restored ??
      (await WorkspaceCommands.create(
        await this.templateName(),
        ...sandboxFor,
        this.settings.template.buildCommand,
      ));

    try {
      await WorkspaceCommands.makeDir(sandbox, this.layout.project);
      await WorkspaceCommands.makeDir(sandbox, this.layout.outputs);

      if (keepable) await this.own(sandbox, taskId);
    } catch (error) {
      await WorkspaceCommands.kill(sandbox);
      throw error;
    }

    return {
      sandbox,
      runningSince,
      billedSeconds: 0,
      keepable,
      fromSnapshot: restored !== undefined,
    };
  }

  /**
   * Finds the sandbox a task works in, by the follow-up convention every agent shares: a resumed task reopens the
   * sandbox its earlier attempt left, a follow-up takes over the sandbox the task it follows up on kept, and any
   * other task, or one whose earlier sandbox is gone or taken, opens a new one. A scheduled run opens a sandbox no
   * follow-up adopts, since `release` closes it.
   *
   * Postcondition: the caller must `release()` the workspace, or `close()` or `keep()` it.
   *
   * @param task The task, whose chain, attempt and previous task say which sandbox it may work in.
   *
   * @param network What a new sandbox may reach. A kept sandbox keeps the network it was opened with.
   *
   * @param options The tags a kept sandbox must carry, a check it must pass, the earlier task to adopt from in
   * place of the task's `previous`, and the snapshot to boot a new sandbox from.
   *
   * @return The workspace, and whether it was reopened, adopted or opened.
   */
  public async forTask(
    task: SandboxTask,
    network?: SandboxNetworkOpts,
    { adopts, tags, accepts, snapshotId }: TaskSandboxOptions = {},
  ): Promise<TaskWorkspace> {
    const chain = task.chain.root;

    const reopened = task.resumed
      ? await this.reopen(task.id, chain).catch((error: unknown) => {
          console.error(`Couldn't reopen the sandbox of ${task.id}`, error);

          return undefined;
        })
      : undefined;

    if (reopened !== undefined)
      return { workspace: reopened, origin: "reopened" };

    const previousId = adopts ?? task.previous?.id;

    const adopted = previousId
      ? await this.adopt(chain, previousId, task.id, { tags, accepts }).catch(
          (error: unknown) => {
            console.error(`Couldn't adopt the sandbox of ${previousId}`, error);

            return undefined;
          },
        )
      : undefined;

    if (adopted !== undefined) return { workspace: adopted, origin: "adopted" };

    const keptFor = task.scheduleId === undefined ? chain : undefined;

    return {
      workspace: await this.open(task.id, network, {
        chain: keptFor,
        tags,
        snapshotId,
      }),
      origin: "opened",
    };
  }

  public async release(
    workspace: Workspace,
    task: SandboxTask,
    { beforeKeep }: ReleaseOptions = {},
  ): Promise<boolean> {
    // INVARIANT: a handed-over task's sandbox stays running and unbilled for the attempt that resumes it.
    if (task.handedOver) return false;

    if (task.scheduleId !== undefined || !workspace.keepable) {
      await this.close(workspace, task);

      return false;
    }

    try {
      await beforeKeep?.(workspace);
    } catch (error) {
      console.error(
        `Couldn't ready sandbox ${workspace.sandbox.sandboxId} to keep`,
        error,
      );

      await this.close(workspace, task);

      return false;
    }

    return this.keep(workspace, task.id, task);
  }

  /**
   * Reconnects to the sandbox an earlier attempt at a task worked in, which outlives the agent's process, and stops
   * whatever that attempt left running in it. That's the sandbox started for the task, or one of its chain's that
   * the task took over with `adopt()`.
   *
   * Postcondition: the sandbox runs for at least `MIN_RESUMED_TIMEOUT_MS`, until `carryOver` sets what's left of its
   * timeout, and the caller must `close()` or `keep()` the workspace.
   *
   * @param taskId The task the sandbox works on.
   *
   * @param chain The first task of the task's chain of follow-ups, when its sandbox may be kept for one.
   *
   * @return The workspace, or undefined when the sandbox no longer exists.
   */
  public async reopen(
    taskId: string,
    chain?: string,
  ): Promise<Workspace | undefined> {
    const own = await WorkspaceCommands.list({ taskId });

    const chained =
      chain === undefined ? [] : await WorkspaceCommands.list({ chain });

    const others = chained.filter(
      ({ sandboxId }) => !own.some((mine) => mine.sandboxId === sandboxId),
    );

    for (const { sandboxId, metadata } of [...own, ...others]) {
      const sandbox = await WorkspaceCommands.connect(
        sandboxId,
        MIN_RESUMED_TIMEOUT_MS,
      );

      const owner = sandbox && (await this.owner(sandbox));

      if (sandbox !== undefined && (owner ?? metadata.taskId) === taskId) {
        await WorkspaceCommands.killLeftovers(sandbox);

        return {
          sandbox,
          runningSince: Date.now(),
          billedSeconds: 0,
          keepable: metadata.keepable === KEEPABLE_METADATA.keepable,
        };
      }
    }

    return undefined;
  }

  /**
   * Takes over the sandbox the task this one follows up on kept with `keep()`, with every file that task left in it.
   *
   * INVARIANT: only tasks whose sandboxes need the same network adopt each other's, since a sandbox keeps the
   * network it was opened with.
   *
   * Postcondition: the sandbox runs for the workbench's whole timeout, and the caller must `close()` or `keep()` the
   * workspace.
   *
   * @param chain The first task of the task's chain of follow-ups.
   *
   * @param previousId The task this one follows up on.
   *
   * @param taskId The task taking the sandbox over.
   *
   * @param options The tags the kept sandbox must carry, and a check it must pass before it's claimed.
   *
   * @return The workspace, or undefined when the earlier task kept no sandbox that's still there.
   */
  public async adopt(
    chain: string,
    previousId: string,
    taskId: string,
    { tags = {}, accepts }: AdoptOptions = {},
  ): Promise<Workspace | undefined> {
    const { keptForMs, timeoutMs } = this.settings;

    if (keptForMs === undefined) return undefined;

    const keptSince = Date.now() - keptForMs * (1 - ADOPT_MARGIN_SHARE);

    const kept = await WorkspaceCommands.list({
      ...tags,
      chain,
      ...this.keepableMetadata(),
    });

    for (const { sandboxId } of kept.filter(
      ({ startedAt }) => startedAt.getTime() > keptSince,
    )) {
      // WARNING: a sandbox kept for another task resumes here too, and pauses itself again at this timeout.
      const sandbox = await WorkspaceCommands.connect(
        sandboxId,
        MIN_RESUMED_TIMEOUT_MS,
      );

      const usable =
        sandbox !== undefined &&
        (accepts === undefined || (await accepts(sandbox)));

      if (usable && (await this.claim(sandbox, previousId))) {
        await this.own(sandbox, taskId);
        await WorkspaceCommands.setTimeout(sandbox, timeoutMs);
        // INVARIANT: a follow-up delivers only the outputs it writes, never those the earlier task delivered.
        await WorkspaceCommands.emptyDir(sandbox, this.layout.outputs);

        return {
          sandbox,
          runningSince: Date.now(),
          billedSeconds: 0,
          keepable: true,
        };
      }
    }

    return undefined;
  }

  public async keep(workspace: Workspace, taskId: string, task: BilledTask) {
    // INVARIANT: a workspace that can't be kept is closed instead, so the caller hands it to `keep()` or
    // `close()` and never both.
    if (!workspace.keepable) {
      await this.close(workspace, task);

      return false;
    }

    try {
      await WorkspaceCommands.write(workspace.sandbox, [
        { path: this.markerPath(keptFile(taskId)), data: taskId },
      ]);

      await WorkspaceCommands.setTimeout(
        workspace.sandbox,
        KEEP_PAUSE_DELAY_MS,
      );
    } catch (error) {
      console.error(
        `Failed to keep sandbox ${workspace.sandbox.sandboxId}`,
        error,
      );

      await this.close(workspace, task);

      return false;
    }

    this.bill(workspace, task);

    return true;
  }

  public async sweepKept() {
    const { keptForMs } = this.settings;

    if (keptForMs === undefined) return 0;

    const startedBefore = Date.now() - keptForMs;
    const paused = await WorkspaceCommands.listPaused(this.keepableMetadata());

    const expired = paused.filter(
      ({ startedAt }) => startedAt.getTime() < startedBefore,
    );

    await Promise.all(
      expired.map(({ sandboxId }) => WorkspaceCommands.killById(sandboxId)),
    );

    return expired.length;
  }

  public keepSweeping() {
    const sweep = () =>
      this.sweepKept().catch((error: unknown) =>
        console.error("Failed to shut down expired sandboxes", error),
      );

    void sweep();
    setInterval(() => void sweep(), SWEEP_INTERVAL_MS).unref();
  }

  public async carryOver(workspace: Workspace, sandboxSeconds: number) {
    workspace.billedSeconds = sandboxSeconds;

    await WorkspaceCommands.setTimeout(
      workspace.sandbox,
      this.remainingMs(workspace),
    );
  }

  public runtimeSeconds(workspace: Workspace) {
    return workspace.billedSeconds + runningSeconds(workspace);
  }

  public async whilePaused<T>(
    workspace: Workspace,
    signal: AbortSignal,
    work: () => Promise<T>,
  ): Promise<T> {
    await WorkspaceCommands.pause(workspace.sandbox);

    workspace.billedSeconds += runningSeconds(workspace);
    workspace.runningSince = undefined;

    try {
      return await work();
    } finally {
      // WARNING: the sandbox stays paused when the task was canceled meanwhile, since it's about to be closed.
      if (!signal.aborted) {
        await WorkspaceCommands.resume(
          workspace.sandbox,
          this.remainingMs(workspace),
        );

        workspace.runningSince = Date.now();
      }
    }
  }

  public async close(workspace: Workspace, task: BilledTask) {
    try {
      await WorkspaceCommands.kill(workspace.sandbox);
    } catch (error) {
      console.error(
        `Failed to kill sandbox ${workspace.sandbox.sandboxId}`,
        error,
      );
    } finally {
      // INVARIANT: the sandbox's runtime is billed to `task` even if shutting it down failed.
      this.bill(workspace, task);
    }
  }

  public run(
    workspace: Workspace,
    script: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CommandOutcome> {
    // INVARIANT: every value in `script` that came from a requester or a model is quoted with `shellQuote`.
    return WorkspaceCommands.shell(
      workspace.sandbox,
      script,
      this.layout.project,
      timeoutMs,
      signal,
    );
  }

  public projectPath(path: string) {
    return posix.join(this.layout.project, path);
  }

  public async writeFile(
    workspace: Workspace,
    path: string,
    data: string | Uint8Array,
  ) {
    await WorkspaceCommands.write(workspace.sandbox, [
      { path: this.projectPath(path), data },
    ]);
  }

  public async readFile(workspace: Workspace, path: string) {
    return WorkspaceCommands.readText(
      workspace.sandbox,
      this.projectPath(path),
    ).catch(() => undefined);
  }

  public async uploadSkills(workspace: Workspace, skills: Skill[]) {
    await WorkspaceCommands.write(
      workspace.sandbox,
      skills.flatMap(skillFiles).map(({ path, text }) => ({
        path: posix.join(this.layout.skills, path),
        data: text,
      })),
    );
  }

  public upload(
    { sandbox }: Workspace,
    files: RemoteFile[],
    { directory = this.layout.uploads, ...options }: WorkspaceUploadOptions,
  ) {
    return UploadServices.copy(
      files,
      {
        write: (path, data) =>
          WorkspaceCommands.write(sandbox, [{ path, data }]),
        size: (path) =>
          WorkspaceCommands.size(sandbox, path).catch(() => undefined),
        remove: (path) => WorkspaceCommands.remove(sandbox, path),
      },
      { directory, ...options },
    );
  }

  public async deliverFile(
    { sandbox }: Workspace,
    path: string,
    { name, mimeType }: FileLabel,
    task: IncomingTask,
  ) {
    const { maxDeliveryBytes } = this.settings;
    const absolute = this.projectPath(path);
    const size = await WorkspaceCommands.size(sandbox, absolute);

    if (size > maxDeliveryBytes) {
      throw new Error(
        `${name} is ${size} bytes, over the ${maxDeliveryBytes} byte artifact limit`,
      );
    }

    const file = await WorkspaceCommands.readStream(sandbox, absolute);

    await task.deliver(artifact(file, { name, mimeType, key: name }));

    return size;
  }

  public async deliverOutputs(
    { sandbox }: Workspace,
    task: OutputTask,
    options: OutputOptions = {},
  ): Promise<Outputs> {
    const { outputs } = this.layout;
    const listed = await WorkspaceCommands.listFiles(sandbox, outputs);

    return OutputServices.deliver(
      listed.map(({ path, bytes }) => ({
        name: posix.relative(outputs, path),
        bytes,
      })),
      {
        read: (name) =>
          WorkspaceCommands.readStream(sandbox, posix.join(outputs, name)),
      },
      task,
      this.cappedOutputs(options),
    );
  }

  public outputsGuide(options: OutputOptions = {}) {
    return outputsGuide(this.layout.outputs, this.cappedOutputs(options));
  }

  private bill(workspace: Workspace, task: BilledTask) {
    const { cpuCount, memoryMB } = this.settings.template;

    task.incrementCost(
      sandboxCostCents(
        this.runtimeSeconds(workspace),
        cpuCount,
        memoryMB / 1024,
      ),
    );
  }

  private cappedOutputs(options: OutputOptions): OutputOptions {
    const { limits = DEFAULT_OUTPUT_LIMITS } = options;
    const { maxDeliveryBytes } = this.settings;
    const fileBytes = Math.min(limits.fileBytes, maxDeliveryBytes);

    return { ...options, limits: { ...limits, fileBytes } };
  }

  private keepableMetadata() {
    return { ...KEEPABLE_METADATA, workbench: this.settings.template.name };
  }

  private markerPath(file: string) {
    return posix.join(this.layout.root, MARKER_DIR, file);
  }

  private async own(sandbox: Sandbox, taskId: string) {
    await WorkspaceCommands.write(sandbox, [
      { path: this.markerPath(OWNER_FILE), data: taskId },
    ]);
  }

  private owner(sandbox: Sandbox) {
    return WorkspaceCommands.readText(
      sandbox,
      this.markerPath(OWNER_FILE),
    ).catch(() => undefined);
  }

  private claim(sandbox: Sandbox, previousId: string) {
    return WorkspaceCommands.rename(
      sandbox,
      this.markerPath(keptFile(previousId)),
      this.markerPath(CLAIMED_FILE),
    ).then(
      () => true,
      () => false,
    );
  }

  private remainingMs({ billedSeconds }: Workspace) {
    return Math.max(
      this.settings.timeoutMs - billedSeconds * 1000,
      MIN_RESUMED_TIMEOUT_MS,
    );
  }
}
