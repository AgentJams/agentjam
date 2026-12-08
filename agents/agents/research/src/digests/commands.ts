import type { Workspace } from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import { projectPack } from "../followUp/utils.js";
import { COMMAND_TIMEOUT_MS, REPORT_FILE } from "../research/constants.js";
import { SandboxServices } from "../sandbox/services.js";
import { PREVIOUS_BRIEF_FILE } from "./constants.js";
import type { LastRun } from "./types.js";

class Commands {
  public async last(task: IncomingTask): Promise<LastRun | undefined> {
    const earlier = task.previous ?? (await task.lastRun());

    if (earlier === undefined) return undefined;

    const pack = projectPack({ attachments: [], previous: earlier });

    return pack === undefined ? undefined : { pack, at: earlier.createdAt };
  }

  public async keepBrief(workspace: Workspace, signal: AbortSignal) {
    const { exitCode } = await SandboxServices.run(
      workspace,
      `mv -f ${REPORT_FILE} ${PREVIOUS_BRIEF_FILE} && rm -rf notes out`,
      COMMAND_TIMEOUT_MS,
      signal,
    );

    return exitCode === 0
      ? SandboxServices.readFile(workspace, PREVIOUS_BRIEF_FILE)
      : undefined;
  }
}

export const DigestCommands = new Commands();
