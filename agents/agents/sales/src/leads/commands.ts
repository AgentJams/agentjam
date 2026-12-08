import {
  WorkspaceCommands,
  type CommandOutcome,
  type Skill,
  type Workspace,
} from "@agentjam/lib-harness";
import { SandboxServices } from "../sandbox/services.js";
import { CLI_TIMEOUT_MS } from "./constants.js";
import type { ReadRows } from "./types.js";
import { fromJsonl, toJsonl } from "./utils.js";

class Commands {
  public isConfigured() {
    return WorkspaceCommands.isConfigured();
  }

  public async open(taskId: string, skills: Skill[]): Promise<Workspace> {
    // INVARIANT: the caller must close the workspace with `SandboxServices.close`, which bills its runtime.
    const workspace = await SandboxServices.open(taskId);

    await SandboxServices.uploadSkills(workspace, skills);

    return workspace;
  }

  public async writeRows(workspace: Workspace, file: string, rows: object[]) {
    await SandboxServices.writeFile(workspace, file, toJsonl(rows));
  }

  public async readRows(workspace: Workspace, file: string): Promise<ReadRows> {
    const text = await SandboxServices.readFile(workspace, file);

    return text === undefined
      ? { rows: [], problem: `There is no file at ${file}.` }
      : fromJsonl(text, file);
  }

  public run(
    workspace: Workspace,
    command: string,
    signal: AbortSignal,
  ): Promise<CommandOutcome> {
    // INVARIANT: every value in `command` that came from a requester or a model is quoted with `shellQuote`.
    return SandboxServices.run(workspace, command, CLI_TIMEOUT_MS, signal);
  }
}

export const LeadCommands = new Commands();
