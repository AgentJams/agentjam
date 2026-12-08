import type { Workspace } from "@agentjam/lib-harness";
import { SandboxServices } from "../sandbox/services.js";
import { SOURCE_INDEX_FILE } from "./constants.js";
import { sourceIndexSchema } from "./types.js";

class Commands {
  public async savedAddresses(workspace: Workspace): Promise<string[]> {
    const text = await SandboxServices.readFile(workspace, SOURCE_INDEX_FILE);

    try {
      const index = sourceIndexSchema.safeParse(JSON.parse(text ?? ""));

      return index.success ? index.data.sources.map(({ url }) => url) : [];
    } catch {
      return [];
    }
  }
}

export const OfferCommands = new Commands();
