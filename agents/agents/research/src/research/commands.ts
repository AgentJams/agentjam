import {
  LEDGER_FILE,
  ledgerFromJson,
  ledgerJson,
  shellQuote,
  withoutImages,
  WorkspaceCommands,
  type CommandOutcome,
  type LedgerRow,
  type Workspace,
} from "@agentjam/lib-harness";
import type { IncomingTask, RemoteFile } from "@agentjam/sdk";
import type { ModelMessage } from "ai";
import { posix } from "node:path";
import { stampOf } from "../digests/utils.js";
import { UPLOADS_DIR } from "../sandbox/constants.js";
import { SandboxServices } from "../sandbox/services.js";
import {
  BRIEF_FILE,
  COMMAND_TIMEOUT_MS,
  PROJECT_PACK_FILE,
  PROJECT_PACK_NAME,
  PROJECT_PACK_TYPE,
  REPORT_FILE,
  RUN_FILE,
} from "./constants.js";
import type { RunRecord } from "./types.js";
import { fileType } from "./utils.js";

class Commands {
  public writeBrief(workspace: Workspace, text: string) {
    return SandboxServices.writeFile(workspace, BRIEF_FILE, text);
  }

  public brief(workspace: Workspace) {
    return SandboxServices.readFile(workspace, BRIEF_FILE);
  }

  public writeLedger(workspace: Workspace, rows: LedgerRow[]) {
    return SandboxServices.writeFile(workspace, LEDGER_FILE, ledgerJson(rows));
  }

  public async ledger(workspace: Workspace): Promise<LedgerRow[] | undefined> {
    const text = await SandboxServices.readFile(workspace, LEDGER_FILE);

    return text === undefined ? undefined : ledgerFromJson(text);
  }

  public async unpack(
    workspace: Workspace,
    pack: RemoteFile,
    signal: AbortSignal,
  ): Promise<CommandOutcome> {
    const upload = posix.join(UPLOADS_DIR, PROJECT_PACK_NAME);

    await WorkspaceCommands.write(workspace.sandbox, [
      { path: upload, data: pack.stream() },
    ]);

    return SandboxServices.run(
      workspace,
      `res unpack ${shellQuote(upload)}`,
      COMMAND_TIMEOUT_MS,
      signal,
    );
  }

  public async status(workspace: Workspace, signal: AbortSignal) {
    const { output } = await SandboxServices.run(
      workspace,
      "res status",
      COMMAND_TIMEOUT_MS,
      signal,
    );

    return output;
  }

  public citeCheck(
    workspace: Workspace,
    file: string,
    allowNone: boolean,
    signal: AbortSignal,
    since?: Date,
  ) {
    return SandboxServices.run(
      workspace,
      `res cite check ${shellQuote(file)}${allowNone ? " --allow-none" : ""}${since === undefined ? "" : ` --since ${shellQuote(stampOf(since))}`}`,
      COMMAND_TIMEOUT_MS,
      signal,
    );
  }

  public async rendered(
    workspace: Workspace,
    file: string,
    output: string,
    signal: AbortSignal,
  ) {
    const { exitCode } = await SandboxServices.run(
      workspace,
      `res cite render ${shellQuote(file)} --out ${shellQuote(output)}`,
      COMMAND_TIMEOUT_MS,
      signal,
    );

    return exitCode === 0
      ? SandboxServices.readFile(workspace, output)
      : undefined;
  }

  public exists({ sandbox }: Workspace, path: string) {
    return WorkspaceCommands.size(
      sandbox,
      SandboxServices.projectPath(path),
    ).then(
      (bytes) => bytes > 0,
      () => false,
    );
  }

  public async madeFromReport(
    workspace: Workspace,
    path: string,
    signal: AbortSignal,
  ) {
    const { exitCode } = await SandboxServices.run(
      workspace,
      `test ! ${shellQuote(REPORT_FILE)} -nt ${shellQuote(path)}`,
      COMMAND_TIMEOUT_MS,
      signal,
    );

    return exitCode === 0;
  }

  public writeLog(
    workspace: Workspace,
    path: string,
    messages: ModelMessage[],
  ) {
    return SandboxServices.writeFile(
      workspace,
      path,
      JSON.stringify(withoutImages(messages), null, 1),
    );
  }

  public writeRun(workspace: Workspace, record: RunRecord) {
    return SandboxServices.writeFile(
      workspace,
      RUN_FILE,
      `${JSON.stringify(record, null, 1)}\n`,
    );
  }

  public deliverFile(workspace: Workspace, path: string, task: IncomingTask) {
    return SandboxServices.deliverFile(
      workspace,
      path,
      { name: posix.basename(path), mimeType: fileType(path) },
      task,
    );
  }

  public async deliverProject(workspace: Workspace, task: IncomingTask) {
    const { exitCode, output } = await SandboxServices.run(
      workspace,
      "res pack",
      COMMAND_TIMEOUT_MS,
      task.signal,
    );

    if (exitCode !== 0)
      throw new Error(`The research project couldn't be packed: ${output}`);

    await SandboxServices.deliverFile(
      workspace,
      PROJECT_PACK_FILE,
      { name: PROJECT_PACK_NAME, mimeType: PROJECT_PACK_TYPE },
      task,
    );
  }
}

export const ResearchCommands = new Commands();
