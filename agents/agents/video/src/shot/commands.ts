import { withoutImages } from "@agentjam/lib-harness";
import type { ModelMessage } from "ai";
import type { LedgerRow } from "../brief/types.js";
import { SandboxCommands } from "../sandbox/commands.js";
import type { Workspace } from "../sandbox/types.js";
import { PROJECT_DIR } from "../toolbox/constants.js";
import { CHECK_TIMEOUT_MS, RENDER_TIMEOUT_MS } from "./constants.js";
import {
  shotSchema,
  type CommandReport,
  type Shot,
  type ShotMaterial,
} from "./types.js";
import { checkCommand, renderCommand, shotFile, shotLogFile } from "./utils.js";

const projectFile = (path: string) => `${PROJECT_DIR}/${path}`;

class Commands {
  public async read(
    { sandbox }: Workspace,
    id: string,
  ): Promise<Shot | undefined> {
    const text = await SandboxCommands.readText(
      sandbox,
      projectFile(shotFile(id, "shot.json")),
    ).catch(() => undefined);

    if (text === undefined) return undefined;

    try {
      const parsed = shotSchema.safeParse(JSON.parse(text));

      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  public async material(
    { sandbox }: Workspace,
    shot: Shot,
  ): Promise<ShotMaterial> {
    const read = (path: string) =>
      SandboxCommands.readText(sandbox, projectFile(path)).catch(() => "");

    const [page, words, tokens] = await Promise.all([
      read(shotFile(shot.id, "index.html")),
      read(shotFile(shot.id, "words.json")),
      read("tokens.css"),
    ]);

    return { shot, page, words, tokens };
  }

  public async writeLog(
    { sandbox }: Workspace,
    id: string,
    messages: ModelMessage[],
  ) {
    const data = `${JSON.stringify(withoutImages(messages), null, 1)}\n`;

    await SandboxCommands.write(sandbox, [
      { path: projectFile(shotLogFile(id)), data },
    ]).catch(() => undefined);
  }

  public check(
    workspace: Workspace,
    id: string,
    rows: LedgerRow[],
    signal: AbortSignal,
  ) {
    return this.report(
      workspace,
      checkCommand(id, rows),
      CHECK_TIMEOUT_MS,
      signal,
    );
  }

  public render(workspace: Workspace, id: string, signal: AbortSignal) {
    return this.report(workspace, renderCommand(id), RENDER_TIMEOUT_MS, signal);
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

export const ShotCommands = new Commands();
