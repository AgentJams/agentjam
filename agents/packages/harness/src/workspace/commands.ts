import {
  CommandExitError,
  FileNotFoundError,
  FileType,
  GuestUnresponsiveError,
  Sandbox,
  SandboxNotFoundError,
  SandboxNotRunningError,
  TimeoutError,
  type SandboxInfo,
  type SandboxNetworkOpts,
} from "e2b";
import {
  DEFAULT_BUILD_COMMAND,
  MAX_CHAIN_SANDBOXES,
  MAX_LISTED_DEPTH,
} from "./constants.js";
import type { CommandOutcome, ListedFile, SandboxFile } from "./types.js";
import { isNotFound, shortened } from "./utils.js";

class Commands {
  public isConfigured() {
    return Boolean(process.env.E2B_API_KEY);
  }

  public async create(
    template: string,
    metadata: Record<string, string>,
    envs: Record<string, string>,
    timeoutMs: number,
    network: SandboxNetworkOpts | undefined,
    keepable: boolean,
    buildCommand = DEFAULT_BUILD_COMMAND,
  ) {
    return this.boot(
      template,
      metadata,
      envs,
      timeoutMs,
      network,
      keepable,
    ).catch((error: unknown) => {
      if (isNotFound(error)) {
        throw new Error(
          `The sandbox template ${template} isn't built yet; build it with ${buildCommand}`,
        );
      }

      throw error;
    });
  }

  public restore(
    snapshotId: string,
    metadata: Record<string, string>,
    envs: Record<string, string>,
    timeoutMs: number,
    network: SandboxNetworkOpts | undefined,
    keepable: boolean,
  ): Promise<Sandbox | undefined> {
    return this.boot(
      snapshotId,
      metadata,
      envs,
      timeoutMs,
      network,
      keepable,
    ).catch(() => undefined);
  }

  public async list(metadata: Record<string, string>): Promise<SandboxInfo[]> {
    return Sandbox.list({
      query: { metadata },
      limit: MAX_CHAIN_SANDBOXES,
      order: "desc",
    }).nextItems();
  }

  public async listPaused(
    metadata: Record<string, string>,
  ): Promise<SandboxInfo[]> {
    const paginator = Sandbox.list({ query: { metadata, state: ["paused"] } });
    const found: SandboxInfo[] = [];

    while (paginator.hasNext) found.push(...(await paginator.nextItems()));

    return found;
  }

  public async connect(
    sandboxId: string,
    timeoutMs: number,
  ): Promise<Sandbox | undefined> {
    try {
      return await Sandbox.connect(sandboxId, { timeoutMs });
    } catch (error) {
      if (error instanceof GuestUnresponsiveError)
        return Sandbox.connect(sandboxId, { timeoutMs, onResume: "reboot" });

      if (
        error instanceof SandboxNotFoundError ||
        error instanceof SandboxNotRunningError
      )
        return undefined;

      throw error;
    }
  }

  public async killLeftovers(sandbox: Sandbox) {
    const leftovers = await sandbox.commands.list();

    await Promise.all(leftovers.map(({ pid }) => sandbox.commands.kill(pid)));
  }

  public async setTimeout(sandbox: Sandbox, timeoutMs: number) {
    await sandbox.setTimeout(timeoutMs);
  }

  public async makeDir(sandbox: Sandbox, path: string) {
    await sandbox.files.makeDir(path);
  }

  public async write(sandbox: Sandbox, files: SandboxFile[]) {
    await sandbox.files.write(files);
  }

  public readText(sandbox: Sandbox, path: string) {
    return sandbox.files.read(path);
  }

  public readBytes(sandbox: Sandbox, path: string) {
    return sandbox.files.read(path, { format: "bytes" });
  }

  public readStream(sandbox: Sandbox, path: string) {
    return sandbox.files.read(path, { format: "stream" });
  }

  public async rename(sandbox: Sandbox, from: string, to: string) {
    await sandbox.files.rename(from, to);
  }

  public async remove(sandbox: Sandbox, path: string) {
    await sandbox.files.remove(path);
  }

  public async size(sandbox: Sandbox, path: string) {
    return (await sandbox.files.getInfo(path)).size;
  }

  public async listFiles(
    sandbox: Sandbox,
    directory: string,
  ): Promise<ListedFile[]> {
    const entries = await sandbox.files
      .list(directory, { depth: MAX_LISTED_DEPTH })
      .catch((error: unknown) => {
        if (error instanceof FileNotFoundError) return [];

        throw error;
      });

    return entries
      .filter(({ type }) => type === FileType.FILE)
      .map(({ path, size }) => ({ path, bytes: size }));
  }

  public async emptyDir(sandbox: Sandbox, path: string) {
    await sandbox.files.remove(path).catch((error: unknown) => {
      if (!(error instanceof FileNotFoundError)) throw error;
    });

    await sandbox.files.makeDir(path);
  }

  public async shell(
    sandbox: Sandbox,
    script: string,
    directory: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CommandOutcome> {
    try {
      // INVARIANT: this is the only place model-written text is executed, and it runs in the task's own
      // sandbox. The host never executes it.
      const { exitCode, stdout, stderr } = await sandbox.commands.run(script, {
        cwd: directory,
        // WARNING: E2B sends this as a Connect RPC deadline, which must be a whole number of
        // milliseconds, so a timeout computed from fractional seconds fails the command outright.
        timeoutMs: Math.ceil(timeoutMs),
        signal,
      });

      return { exitCode, output: shortened(`${stdout}\n${stderr}`) };
    } catch (error) {
      if (error instanceof CommandExitError) {
        return {
          exitCode: error.exitCode,
          output: shortened(`${error.stdout}\n${error.stderr}`),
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

  public async pause(sandbox: Sandbox) {
    await sandbox.pause();
  }

  public async resume(sandbox: Sandbox, timeoutMs: number) {
    await sandbox.connect({ timeoutMs });
  }

  public async kill(sandbox: Sandbox) {
    await sandbox.kill();
  }

  public async killById(sandboxId: string) {
    await Sandbox.kill(sandboxId);
  }

  private boot(
    source: string,
    metadata: Record<string, string>,
    envs: Record<string, string>,
    timeoutMs: number,
    network: SandboxNetworkOpts | undefined,
    keepable: boolean,
  ) {
    // INVARIANT: a sandbox reaches the internet only through `network`, and not at all without it.
    const reach =
      network === undefined ? { allowInternetAccess: false } : { network };

    const lifecycle = keepable
      ? { lifecycle: { onTimeout: "pause" as const, autoResume: false } }
      : {};

    return Sandbox.create(source, {
      timeoutMs,
      envs,
      metadata,
      ...reach,
      ...lifecycle,
    });
  }
}

export const WorkspaceCommands = new Commands();
