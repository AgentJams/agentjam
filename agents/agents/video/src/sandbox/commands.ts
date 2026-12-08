import { CommandExitError, TimeoutError, type Sandbox } from "e2b";
import {
  COMMAND_ENVS,
  MAX_COMMAND_OUTPUT_CHARS,
  MAX_SHELL_OUTPUT_HEAD_CHARS,
  MAX_SHELL_OUTPUT_TAIL_CHARS,
  WORKSPACE_DIR,
} from "./constants.js";
import type { CommandOutcome, SandboxFile } from "./types.js";

const tail = (text: string) => text.slice(-MAX_COMMAND_OUTPUT_CHARS);

const ends = (text: string) => {
  const output = text.trim();

  const dropped =
    output.length - MAX_SHELL_OUTPUT_HEAD_CHARS - MAX_SHELL_OUTPUT_TAIL_CHARS;

  return dropped <= 0
    ? output
    : `${output.slice(0, MAX_SHELL_OUTPUT_HEAD_CHARS)}\n[${dropped} characters left out]\n${output.slice(-MAX_SHELL_OUTPUT_TAIL_CHARS)}`;
};

class Commands {
  public isConfigured() {
    return Boolean(process.env.E2B_API_KEY);
  }

  public async write(sandbox: Sandbox, files: SandboxFile[]) {
    await sandbox.files.write(files);
  }

  public readText(sandbox: Sandbox, path: string) {
    return sandbox.files.read(path);
  }

  public async rename(sandbox: Sandbox, from: string, to: string) {
    await sandbox.files.rename(from, to);
  }

  public async remove(sandbox: Sandbox, path: string) {
    await sandbox.files.remove(path);
  }

  public readBytes(sandbox: Sandbox, path: string) {
    return sandbox.files.read(path, { format: "bytes" });
  }

  public readBlob(sandbox: Sandbox, path: string) {
    return sandbox.files.read(path, { format: "blob" });
  }

  public readStream(sandbox: Sandbox, path: string) {
    return sandbox.files.read(path, { format: "stream" });
  }

  public exists(sandbox: Sandbox, path: string) {
    return sandbox.files.exists(path);
  }

  public async size(sandbox: Sandbox, path: string) {
    return (await sandbox.files.getInfo(path)).size;
  }

  public run(
    sandbox: Sandbox,
    command: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CommandOutcome> {
    // WARNING: `command` runs in a shell, so it must contain no text from the requester or the model.
    return this.execute(
      sandbox,
      command,
      WORKSPACE_DIR,
      timeoutMs,
      signal,
      tail,
    );
  }

  public shell(
    sandbox: Sandbox,
    script: string,
    directory: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CommandOutcome> {
    // INVARIANT: this is the only place model-written text is executed, and it runs in the task's own
    // sandbox, which has no internet access and holds no keys. The host never executes it.
    return this.execute(sandbox, script, directory, timeoutMs, signal, ends);
  }

  private async execute(
    sandbox: Sandbox,
    command: string,
    cwd: string,
    timeoutMs: number,
    signal: AbortSignal,
    shorten: (output: string) => string,
  ): Promise<CommandOutcome> {
    try {
      const { exitCode, stdout, stderr } = await sandbox.commands.run(command, {
        cwd,
        envs: COMMAND_ENVS,
        // WARNING: E2B sends this as a Connect RPC deadline, which must be a whole number of
        // milliseconds, so a timeout computed from fractional seconds fails the command outright.
        timeoutMs: Math.ceil(timeoutMs),
        signal,
      });

      return { exitCode, output: shorten(`${stdout}\n${stderr}`) };
    } catch (error) {
      if (error instanceof CommandExitError) {
        return {
          exitCode: error.exitCode,
          output: shorten(`${error.stdout}\n${error.stderr}`),
        };
      }

      if (error instanceof TimeoutError) {
        return {
          exitCode: -1,
          output: `The command timed out after ${timeoutMs / 1000} seconds`,
        };
      }

      throw error;
    }
  }
}

export const SandboxCommands = new Commands();
