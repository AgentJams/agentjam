import type { CommandOutcome } from "@agentjam/lib-harness";
import { CommandExitError, type Sandbox } from "e2b";

class Commands {
  public async asRoot(
    sandbox: Sandbox,
    script: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CommandOutcome> {
    // INVARIANT: the script is a constant of this agent. Nothing from a requester, a model or a
    // website is ever part of it.
    try {
      const { exitCode, stdout, stderr } = await sandbox.commands.run(script, {
        user: "root",
        cwd: "/",
        timeoutMs,
        signal,
      });

      return { exitCode, output: `${stdout}\n${stderr}` };
    } catch (error) {
      if (error instanceof CommandExitError) {
        return {
          exitCode: error.exitCode,
          output: `${error.stdout}\n${error.stderr}`,
        };
      }

      throw error;
    }
  }

  public async writeAsRoot(sandbox: Sandbox, path: string, data: string) {
    await sandbox.files.write(path, data, { user: "root" });
  }
}

export const SandboxCommands = new Commands();
