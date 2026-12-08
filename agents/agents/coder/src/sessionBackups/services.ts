import { errorMessage } from "@agentjam/lib-errors";
import type { IncomingTask } from "@agentjam/sdk";
import { sessionId } from "../pi/utils.js";
import type { CodingSandbox } from "../sandbox/services.js";
import { TraceCommands } from "../traces/commands.js";
import { isSameRepository } from "../triggers/utils.js";
import { SESSION_CONVERSATION } from "./constants.js";
import {
  sessionBackupSchema,
  type SessionSource,
  tracedInputSchema,
} from "./types.js";

class Services {
  public async save(task: IncomingTask, sandbox: CodingSandbox) {
    if (!sandbox.keepsSession || !TraceCommands.isConnected()) return;

    try {
      const backup = await sandbox.sessionBackup();

      if (backup) {
        await TraceCommands.saveConversation(task.id, SESSION_CONVERSATION, {
          messages: [backup],
          steps: 1,
        });
      }
    } catch (error) {
      console.error(
        `Couldn't back up the pi session of task ${task.id}: ${errorMessage(error)}`,
      );
    }
  }

  public async restore(
    task: IncomingTask,
    sandbox: CodingSandbox,
    { session, continues, repository }: SessionSource,
  ) {
    const forkFrom = session?.forkFrom;

    if (
      continues === undefined ||
      forkFrom !== sessionId(continues) ||
      !TraceCommands.isConnected()
    ) {
      return;
    }

    try {
      if (await sandbox.holdsSession(forkFrom)) return;

      const backup = await this.backupOf(task, continues, repository);

      if (backup?.name.endsWith(`_${forkFrom}.jsonl`)) {
        await sandbox.restoreSession(backup);
      }
    } catch (error) {
      console.error(
        `Couldn't restore the pi session of task ${continues}: ${errorMessage(error)}`,
      );
    }
  }

  private async backupOf(
    task: IncomingTask,
    taskId: string,
    repository: string,
  ) {
    const trace = await TraceCommands.trace(taskId);
    const input = tracedInputSchema.safeParse(trace?.input);

    // INVARIANT: a session holds what pi read of its requester's repository, so only the same requester's
    // task on the same repository gets it back.
    if (
      trace?.principal !== task.principal ||
      !input.success ||
      !isSameRepository(input.data.repository, repository)
    ) {
      return undefined;
    }

    const conversation = (await TraceCommands.conversations(taskId)).find(
      ({ functionId }) => functionId === SESSION_CONVERSATION,
    );

    const backup = sessionBackupSchema.safeParse(conversation?.messages[0]);

    return backup.success ? backup.data : undefined;
  }
}

export const SessionBackupServices = new Services();
