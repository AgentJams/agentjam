import {
  KEPT_FOR_MS,
  TemplateServices,
  Workbench,
  WorkspaceCommands,
  type BilledTask,
  type SandboxTask,
  type WorkspaceUploadOptions,
} from "@agentjam/lib-harness";
import { artifact, type IncomingTask, type RemoteFile } from "@agentjam/sdk";
import { readFile } from "node:fs/promises";
import type { NarrationClip } from "../narration/types.js";
import type { Scene } from "../script/types.js";
import type { SandboxStyle } from "../style/types.js";
import { SandboxCommands } from "./commands.js";
import {
  COMMAND_ENVS,
  FILM_GATE_TIMEOUT_MS,
  HELPER_FILES,
  MAX_VIDEO_BYTES,
  METRICS_TIMEOUT_MS,
  SANDBOX_TIMEOUT_MS,
  SHEET_TIMEOUT_MS,
  STITCH_TIMEOUT_MS,
  TEMPLATE_DIR,
  TRANSCRIBE_TIMEOUT_MS,
  UNTAGGED_KEPT_METADATA,
  WORKSPACE_LAYOUT,
} from "./constants.js";
import { sandboxTemplate } from "./template.js";
import type {
  BeatTiming,
  FileLabel,
  FilmMetrics,
  HeardNarration,
  LayoutAudit,
  RenderOutcome,
  RenderProfile,
  SceneMetrics,
  SheetFrame,
  Workspace,
} from "./types.js";
import {
  auditFile,
  BOUNDARIES_FILE,
  contactSheetCommand,
  FILM_METRICS_FILE,
  filmGateCommand,
  metricsCommand,
  metricsFile,
  NARRATION_MANIFEST_FILE,
  renderCommand,
  renderedVideoFile,
  sceneFile,
  sheetFile,
  sheetFramesFile,
  stitchCommand,
  styleFile,
  timelineFile,
  transcribeCommand,
  WORDS_FILE,
  workspacePath,
} from "./utils.js";

const helperFiles = () =>
  Promise.all(
    HELPER_FILES.map(async (path) => ({
      path: workspacePath(path),
      data: await readFile(`${TEMPLATE_DIR}${path}`, "utf8"),
    })),
  );

// INVARIANT: no credential is passed in `envs` and no task opens a sandbox with network options, so
// the sandbox stays offline and holds no keys.
const workbench = new Workbench({
  template: sandboxTemplate(),
  layout: WORKSPACE_LAYOUT,
  envs: COMMAND_ENVS,
  timeoutMs: SANDBOX_TIMEOUT_MS,
  maxDeliveryBytes: MAX_VIDEO_BYTES,
  keptForMs: KEPT_FOR_MS,
});

class Services {
  public isConfigured() {
    return SandboxCommands.isConfigured();
  }

  public buildTemplate() {
    return TemplateServices.build(sandboxTemplate());
  }

  public open(taskId: string) {
    return workbench.open(taskId);
  }

  public forTask(task: SandboxTask, adopts: string | false) {
    return workbench.forTask(task, undefined, { adopts });
  }

  public release(
    workspace: Workspace,
    task: SandboxTask,
    beforeKeep: (workspace: Workspace) => Promise<void>,
  ) {
    return workbench.release(workspace, task, { beforeKeep });
  }

  public deliverOutputs(workspace: Workspace, task: IncomingTask) {
    return workbench.deliverOutputs(workspace, task);
  }

  public outputsGuide() {
    return workbench.outputsGuide();
  }

  public upload(
    workspace: Workspace,
    files: RemoteFile[],
    options: WorkspaceUploadOptions,
  ) {
    return workbench.upload(workspace, files, options);
  }

  public async sweepKept() {
    return (await workbench.sweepKept()) + (await this.sweepUntagged());
  }

  public keepSweeping() {
    workbench.keepSweeping();

    void this.sweepUntagged().catch((error: unknown) =>
      console.error("Failed to shut down expired sandboxes", error),
    );
  }

  public carryOver(workspace: Workspace, sandboxSeconds: number) {
    return workbench.carryOver(workspace, sandboxSeconds);
  }

  public runtimeSeconds(workspace: Workspace) {
    return workbench.runtimeSeconds(workspace);
  }

  public whilePaused<T>(
    workspace: Workspace,
    signal: AbortSignal,
    work: () => Promise<T>,
  ) {
    return workbench.whilePaused(workspace, signal, work);
  }

  public async uploadHelpers({ sandbox }: Workspace) {
    await SandboxCommands.write(sandbox, await helperFiles());
  }

  public async uploadNarration({ sandbox }: Workspace, clips: NarrationClip[]) {
    const manifest = Object.fromEntries(
      clips.map(({ beatId, file, durationSeconds }) => [
        beatId,
        { file, durationSeconds },
      ]),
    );

    await SandboxCommands.write(sandbox, [
      ...(await helperFiles()),
      {
        path: workspacePath(NARRATION_MANIFEST_FILE),
        data: JSON.stringify(manifest),
      },
      ...clips.map(({ file, wav }) => ({
        path: workspacePath(`narration/${file}`),
        data: wav,
      })),
    ]);
  }

  public async transcribe(
    { sandbox }: Workspace,
    beatIds: string[],
    signal: AbortSignal,
  ): Promise<HeardNarration> {
    const { exitCode, output } = await SandboxCommands.run(
      sandbox,
      transcribeCommand(beatIds),
      TRANSCRIBE_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0)
      throw new Error(`Transcribing the narration failed: ${output}`);

    return JSON.parse(
      await SandboxCommands.readText(sandbox, workspacePath(WORDS_FILE)),
    );
  }

  public async renderScene(
    { sandbox }: Workspace,
    scene: Scene,
    code: string,
    profile: RenderProfile,
    style: SandboxStyle,
    signal: AbortSignal,
  ): Promise<RenderOutcome> {
    await SandboxCommands.write(sandbox, [
      { path: workspacePath(sceneFile(scene)), data: code },
      { path: workspacePath(styleFile(scene)), data: JSON.stringify(style) },
    ]);

    const { exitCode, output } = await SandboxCommands.run(
      sandbox,
      renderCommand(scene, profile),
      profile.timeoutMs,
      signal,
    );

    if (exitCode !== 0) return { ok: false, error: output };

    const [timeline, audit] = await Promise.all([
      SandboxCommands.readText(sandbox, workspacePath(timelineFile(scene))),
      SandboxCommands.readText(sandbox, workspacePath(auditFile(scene))),
    ]);

    return {
      ok: true,
      videoPath: renderedVideoFile(scene, profile),
      timeline: JSON.parse(timeline) as BeatTiming[],
      audit: JSON.parse(audit) as LayoutAudit,
    };
  }

  public async measureScene(
    { sandbox }: Workspace,
    scene: Scene,
    videoPath: string,
    signal: AbortSignal,
  ): Promise<SceneMetrics> {
    // WARNING: the scene must have just been rendered to `videoPath`, so its layout audit is current.
    const { exitCode, output } = await SandboxCommands.run(
      sandbox,
      metricsCommand(scene, videoPath),
      METRICS_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0)
      throw new Error(`Measuring the scene failed: ${output}`);

    return JSON.parse(
      await SandboxCommands.readText(
        sandbox,
        workspacePath(metricsFile(scene)),
      ),
    );
  }

  public async contactSheet(
    { sandbox }: Workspace,
    name: string,
    videoPath: string,
    frames: SheetFrame[],
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    await SandboxCommands.write(sandbox, [
      {
        path: workspacePath(sheetFramesFile(name)),
        data: JSON.stringify(frames),
      },
    ]);

    const { exitCode, output } = await SandboxCommands.run(
      sandbox,
      contactSheetCommand(name, videoPath),
      SHEET_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0)
      throw new Error(`Capturing a contact sheet failed: ${output}`);

    return SandboxCommands.readBytes(sandbox, workspacePath(sheetFile(name)));
  }

  public async stitch(
    { sandbox }: Workspace,
    videoPaths: string[],
    grain: boolean,
    signal: AbortSignal,
  ): Promise<string> {
    const outputPath = "explainer.mp4";

    const { exitCode, output } = await SandboxCommands.run(
      sandbox,
      stitchCommand(videoPaths, outputPath, grain),
      STITCH_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0)
      throw new Error(`Stitching the video failed: ${output}`);

    return outputPath;
  }

  public async inspectFilm(
    { sandbox }: Workspace,
    videoPath: string,
    boundarySeconds: number[],
    signal: AbortSignal,
  ): Promise<FilmMetrics> {
    await SandboxCommands.write(sandbox, [
      {
        path: workspacePath(BOUNDARIES_FILE),
        data: JSON.stringify(boundarySeconds),
      },
    ]);

    const { exitCode, output } = await SandboxCommands.run(
      sandbox,
      filmGateCommand(videoPath),
      FILM_GATE_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0)
      throw new Error(`Inspecting the video failed: ${output}`);

    return JSON.parse(
      await SandboxCommands.readText(sandbox, workspacePath(FILM_METRICS_FILE)),
    );
  }

  public async deliverVideo(
    workspace: Workspace,
    videoPath: string,
    name: string,
    task: IncomingTask,
  ) {
    await this.deliverFile(
      workspace,
      videoPath,
      { name, mimeType: "video/mp4" },
      task,
    );
  }

  public async deliverFile(
    { sandbox }: Workspace,
    filePath: string,
    { name, mimeType }: FileLabel,
    task: IncomingTask,
  ) {
    const path = workspacePath(filePath);
    const size = await SandboxCommands.size(sandbox, path);

    if (size > MAX_VIDEO_BYTES) {
      throw new Error(
        `${name} is ${size} bytes, over the ${MAX_VIDEO_BYTES} byte artifact limit`,
      );
    }

    await task.step(
      `Delivering ${name}`,
      async () => {
        const file = await SandboxCommands.readStream(sandbox, path);

        await task.deliver(artifact(file, { name, mimeType, key: name }));
      },
      { done: `Delivered ${name}` },
    );

    return size;
  }

  public close(workspace: Workspace, task: BilledTask) {
    return workbench.close(workspace, task);
  }

  private async sweepUntagged() {
    // WARNING: sandboxes kept before the video agent's moved onto the harness's workbench carry no
    // workbench tag, so the workbench's own sweep never shuts them down.
    const startedBefore = Date.now() - KEPT_FOR_MS;
    const paused = await WorkspaceCommands.listPaused(UNTAGGED_KEPT_METADATA);

    const expired = paused.filter(
      ({ metadata, startedAt }) =>
        metadata.workbench === undefined && startedAt.getTime() < startedBefore,
    );

    await Promise.all(
      expired.map(({ sandboxId }) => WorkspaceCommands.killById(sandboxId)),
    );

    return expired.length;
  }
}

export const SandboxServices = new Services();
