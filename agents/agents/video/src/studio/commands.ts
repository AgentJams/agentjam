import { errorMessage } from "@agentjam/lib-errors";
import { resolvedPath, skillFiles, withoutImages } from "@agentjam/lib-harness";
import type { Attachment, IncomingTask } from "@agentjam/sdk";
import type { ModelMessage } from "ai";
import { posix } from "node:path";
import type { Ledger } from "../brief/types.js";
import { briefJson, ledgerFromJson, tokensCss } from "../brief/utils.js";
import { CraftServices } from "../craft/services.js";
import { REFERENCE_UPLOAD_LIMITS } from "../editing/constants.js";
import type { SourceFootage } from "../editing/types.js";
import type { NarrationClip } from "../narration/types.js";
import { SandboxCommands } from "../sandbox/commands.js";
import { SandboxServices } from "../sandbox/services.js";
import type { Workspace } from "../sandbox/types.js";
import { workspacePath } from "../sandbox/utils.js";
import type { CommandReport } from "../shot/types.js";
import { PROJECT_DIR, SKILLS_DIR } from "../toolbox/constants.js";
import {
  ASSEMBLE_TIMEOUT_MS,
  ASSEMBLY_FILE,
  BASE_FILE,
  BRIEF_FILE,
  DIRECTOR_LOG_FILE,
  EDIT_PROJECT_FILE,
  EDITED_FILE,
  FINAL_FILE,
  GATE_FILE,
  GATE_TIMEOUT_MS,
  INGEST_TIMEOUT_MS,
  PACK_FILE,
  PACK_TIMEOUT_MS,
  PACK_UPLOAD_FILE,
  REFERENCE_DIR,
  SESSION_DRAFT_FILE,
  SESSION_FILE,
  SUBTITLES_TYPE,
  TOKENS_FILE,
  UNPACK_TIMEOUT_MS,
  UPLOAD_FILE,
  VOICE_DIR,
} from "./constants.js";
import {
  assemblySchema,
  baseSchema,
  gateSchema,
  savedSessionSchema,
  type Assembly,
  type Base,
  type Clip,
  type Gate,
  type ProjectDelivery,
  type SavedSession,
} from "./types.js";
import {
  clipArtifact,
  clipFile,
  EMPTY_ASSEMBLY,
  ingestCommand,
  projectFiles,
  unpackCommand,
} from "./utils.js";

class Commands {
  public async ingest(
    workspace: Workspace,
    footage: SourceFootage,
    pack: Attachment | undefined,
    signal: AbortSignal,
  ): Promise<Base> {
    const { sandbox } = workspace;

    await this.prepare(workspace);

    await SandboxCommands.write(sandbox, [
      ...(footage.kind === "video"
        ? [{ path: workspacePath(UPLOAD_FILE), data: footage.video.stream() }]
        : []),
      ...(pack
        ? [{ path: workspacePath(PACK_UPLOAD_FILE), data: pack.stream() }]
        : []),
    ]);

    const { exitCode, output } = await SandboxCommands.run(
      sandbox,
      ingestCommand(footage, pack !== undefined),
      INGEST_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0) {
      throw new Error(
        footage.kind === "video"
          ? `The video couldn't be read: ${output}`
          : `The canvas couldn't be made: ${output}`,
      );
    }

    return this.base(workspace);
  }

  public async prepare(workspace: Workspace) {
    const skills = await CraftServices.skills();

    await SandboxServices.uploadHelpers(workspace);

    await SandboxCommands.write(
      workspace.sandbox,
      skills.flatMap(skillFiles).map(({ path, text }) => ({
        path: `${SKILLS_DIR}/${path}`,
        data: text,
      })),
    );
  }

  public async forgetSession({ sandbox }: Workspace) {
    await SandboxCommands.remove(sandbox, workspacePath(SESSION_FILE));
  }

  public async unpack(
    workspace: Workspace,
    video: Attachment | undefined,
    signal: AbortSignal,
  ): Promise<Assembly | undefined> {
    const { exitCode, output } = await SandboxCommands.run(
      workspace.sandbox,
      unpackCommand(),
      UNPACK_TIMEOUT_MS,
      signal,
    );

    if (exitCode !== 0)
      throw new Error(
        `The earlier edit's project couldn't be opened: ${output}`,
      );

    const packed = await this.assembly(workspace);

    if (video !== undefined && packed !== EMPTY_ASSEMBLY) {
      await SandboxCommands.write(workspace.sandbox, [
        { path: workspacePath(FINAL_FILE), data: video.stream() },
      ]);

      return packed;
    }

    const assembled = await this.assemble(workspace, true, signal);

    return assembled.ok ? this.assembly(workspace) : undefined;
  }

  public async reuse(workspace: Workspace): Promise<Assembly | undefined> {
    await this.prepare(workspace);

    return this.assembly(workspace);
  }

  public async findMissingReferences({ sandbox }: Workspace, paths: string[]) {
    const root = `${PROJECT_DIR}/${REFERENCE_DIR}`;

    const found = await Promise.all(
      paths.map(async (path) => {
        const resolved = resolvedPath(path, PROJECT_DIR, root);

        return (
          resolved !== undefined &&
          resolved !== root &&
          (await SandboxCommands.exists(sandbox, resolved))
        );
      }),
    );

    return paths.filter((_, index) => !found[index]);
  }

  public async saveFiles(
    { sandbox }: Workspace,
    files: Attachment[],
    directory: string,
  ) {
    const paths = projectFiles(files, directory);

    if (files.length > 0) {
      await SandboxCommands.write(
        sandbox,
        files.map((file, index) => ({
          path: `${PROJECT_DIR}/${paths[index]}`,
          data: file.stream(),
        })),
      );
    }

    return paths;
  }

  public async saveReferences(
    workspace: Workspace,
    files: Attachment[],
    signal: AbortSignal,
  ) {
    const { taken, skipped } = await SandboxServices.upload(workspace, files, {
      directory: `${PROJECT_DIR}/${REFERENCE_DIR}`,
      limits: REFERENCE_UPLOAD_LIMITS,
      signal,
    });

    return {
      references: taken.map(({ path }) => posix.relative(PROJECT_DIR, path)),
      leftOut: skipped,
    };
  }

  public async deliverVideos(
    workspace: Workspace,
    clips: Clip[],
    task: IncomingTask,
  ) {
    if (clips.length === 0) {
      await SandboxServices.deliverVideo(
        workspace,
        FINAL_FILE,
        EDITED_FILE,
        task,
      );

      return;
    }

    for (const { name } of clips) {
      await SandboxServices.deliverVideo(
        workspace,
        clipFile(name, "mp4"),
        clipArtifact(name, "mp4"),
        task,
      );

      if (await this.exists(workspace, clipFile(name, "srt"))) {
        await SandboxServices.deliverFile(
          workspace,
          clipFile(name, "srt"),
          { name: clipArtifact(name, "srt"), mimeType: SUBTITLES_TYPE },
          task,
        );
      }
    }
  }

  /**
   * Packs the project with `vid pack`, its director's conversation beside it, and delivers it to
   * the task, for a follow-up to change. A project that can't be packed or is too large is left out.
   *
   * @param workspace The task's workspace.
   * @param messages The director's conversation, which is written into the project without its images.
   * @param task The task to deliver the project to, whose signal aborts the work.
   * @return Whether the project went out, and why not when it didn't.
   */
  public async deliverProject(
    workspace: Workspace,
    messages: ModelMessage[],
    task: IncomingTask,
  ): Promise<ProjectDelivery> {
    await SandboxCommands.write(workspace.sandbox, [
      {
        path: workspacePath(DIRECTOR_LOG_FILE),
        data: `${JSON.stringify(withoutImages(messages), null, 1)}\n`,
      },
    ]);

    const packed = await this.report(
      workspace,
      "vid pack",
      PACK_TIMEOUT_MS,
      task.signal,
    );

    if (!packed.ok) return { delivered: false, reason: packed.output };

    try {
      const bytes = await SandboxServices.deliverFile(
        workspace,
        PACK_FILE,
        { name: EDIT_PROJECT_FILE, mimeType: "application/zip" },
        task,
      );

      return { delivered: true, bytes };
    } catch (error) {
      if (task.signal.aborted) throw error;

      return { delivered: false, reason: errorMessage(error) };
    }
  }

  public async saveSession({ sandbox }: Workspace, session: SavedSession) {
    await SandboxCommands.write(sandbox, [
      {
        path: workspacePath(SESSION_DRAFT_FILE),
        data: JSON.stringify(session),
      },
    ]);

    // INVARIANT: `loadSession` returns this session, or the one saved before it if the write was
    // interrupted, since the draft replaces the last save only once it is written whole.
    await SandboxCommands.rename(
      sandbox,
      workspacePath(SESSION_DRAFT_FILE),
      workspacePath(SESSION_FILE),
    );
  }

  public async loadSession(
    workspace: Workspace,
  ): Promise<SavedSession | undefined> {
    try {
      return savedSessionSchema.parse(
        JSON.parse((await this.text(workspace, SESSION_FILE)) ?? ""),
      );
    } catch {
      return undefined;
    }
  }

  public async ledger(workspace: Workspace): Promise<Ledger | undefined> {
    const text = await this.text(workspace, BRIEF_FILE);

    return text === undefined ? undefined : ledgerFromJson(text);
  }

  public async base({ sandbox }: Workspace): Promise<Base> {
    return baseSchema.parse(
      JSON.parse(
        await SandboxCommands.readText(sandbox, workspacePath(BASE_FILE)),
      ),
    );
  }

  public async writeLedger({ sandbox }: Workspace, ledger: Ledger) {
    await SandboxCommands.write(sandbox, [
      { path: workspacePath(BRIEF_FILE), data: briefJson(ledger) },
    ]);
  }

  public async writeTokens({ sandbox }: Workspace, ledger: Ledger) {
    await SandboxCommands.write(sandbox, [
      { path: workspacePath(TOKENS_FILE), data: tokensCss(ledger.theme) },
    ]);
  }

  public async saveVoices({ sandbox }: Workspace, clips: NarrationClip[]) {
    const files = clips.map(({ file, wav }) => ({
      path: `${VOICE_DIR}/${file}`,
      data: wav,
    }));

    await SandboxCommands.write(
      sandbox,
      files.map(({ path, data }) => ({ path: `${PROJECT_DIR}/${path}`, data })),
    );

    return files.map(({ path }) => path);
  }

  public assemble(
    workspace: Workspace,
    skipUnrendered: boolean,
    signal: AbortSignal,
  ) {
    return this.report(
      workspace,
      `vid assemble${skipUnrendered ? " --skip-unrendered" : ""}`,
      ASSEMBLE_TIMEOUT_MS,
      signal,
    );
  }

  public async gate(
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<Gate | undefined> {
    await this.report(workspace, "vid gate", GATE_TIMEOUT_MS, signal);

    try {
      return gateSchema.parse(
        JSON.parse((await this.text(workspace, GATE_FILE)) ?? ""),
      );
    } catch {
      return undefined;
    }
  }

  public async assembly(workspace: Workspace): Promise<Assembly> {
    try {
      return assemblySchema.parse(
        JSON.parse((await this.text(workspace, ASSEMBLY_FILE)) ?? ""),
      );
    } catch {
      return EMPTY_ASSEMBLY;
    }
  }

  public exists({ sandbox }: Workspace, path: string) {
    return SandboxCommands.exists(sandbox, workspacePath(path));
  }

  public text(
    { sandbox }: Workspace,
    path: string,
  ): Promise<string | undefined> {
    return SandboxCommands.readText(sandbox, workspacePath(path)).catch(
      () => undefined,
    );
  }

  private async report(
    { sandbox }: Workspace,
    command: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CommandReport> {
    const { exitCode, output } = await SandboxCommands.shell(
      sandbox,
      command,
      PROJECT_DIR,
      timeoutMs,
      signal,
    );

    return { ok: exitCode === 0, output };
  }
}

export const StudioCommands = new Commands();
