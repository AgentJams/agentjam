import { SandboxCommands } from "../sandbox/commands.js";
import type { Workspace } from "../sandbox/types.js";
import { PROJECT_DIR } from "../toolbox/constants.js";
import { STRIPS_TIMEOUT_MS } from "./constants.js";
import type { Strip, StripImage } from "./types.js";
import { stripFile, stripsCommand } from "./utils.js";

class Commands {
  public async strips(
    { sandbox }: Workspace,
    strips: Strip[],
    signal: AbortSignal,
  ): Promise<StripImage[]> {
    await SandboxCommands.shell(
      sandbox,
      stripsCommand(strips),
      PROJECT_DIR,
      STRIPS_TIMEOUT_MS,
      signal,
    );

    return Promise.all(
      strips.map(async (strip) => ({
        strip,
        image: await SandboxCommands.readBytes(
          sandbox,
          `${PROJECT_DIR}/${stripFile(strip)}`,
        ).catch(() => undefined),
      })),
    );
  }
}

export const ReviewCommands = new Commands();
