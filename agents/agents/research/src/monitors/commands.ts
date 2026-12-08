import { shellQuote, type Workspace } from "@agentjam/lib-harness";
import {
  findRecappedFile,
  type IncomingTask,
  type TaskRecap,
} from "@agentjam/sdk";
import { isDeepStrictEqual } from "node:util";
import { SandboxServices } from "../sandbox/services.js";
import {
  EXTRACT_TIMEOUT_MS,
  EXTRACTOR_FILE,
  MAX_STATE_BYTES,
  MONITOR_STATE_NAME,
} from "./constants.js";
import {
  monitorStateSchema,
  valuesSchema,
  type Extraction,
  type Previous,
} from "./types.js";

class Commands {
  public async previous(
    task: IncomingTask,
    urls: string[],
    info: string,
  ): Promise<Previous | undefined> {
    const last = await task.lastRun();

    if (last === undefined) return undefined;

    const [script, kept] = await Promise.all(
      [EXTRACTOR_FILE, MONITOR_STATE_NAME].map((name) =>
        this.fileText(last, name),
      ),
    );

    if (script === undefined || kept === undefined) return undefined;

    const state = monitorStateSchema.safeParse(this.parsed(kept));

    return state.success &&
      state.data.info === info &&
      isDeepStrictEqual(state.data.urls, urls)
      ? { ...state.data, script }
      : undefined;
  }

  public async extract(
    workspace: Workspace,
    out: string,
    signal: AbortSignal,
  ): Promise<Extraction> {
    const command = `res extract ${shellQuote(EXTRACTOR_FILE)} --out ${shellQuote(out)}`;

    const { exitCode, output } = await SandboxServices.run(
      workspace,
      command,
      EXTRACT_TIMEOUT_MS,
      signal,
    );

    const values =
      exitCode === 0
        ? valuesSchema.safeParse(
            this.parsed((await SandboxServices.readFile(workspace, out)) ?? ""),
          )
        : undefined;

    return { values: values?.success ? values.data : undefined, output };
  }

  private async fileText(recap: TaskRecap, name: string) {
    const file = findRecappedFile(recap, name);

    if (file === undefined || (file.size ?? 0) > MAX_STATE_BYTES)
      return undefined;

    return file.text().catch(() => undefined);
  }

  private parsed(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }
}

export const MonitorCommands = new Commands();
