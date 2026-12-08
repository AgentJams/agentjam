import { WorkspaceCommands, type Workspace } from "@agentjam/lib-harness";
import { Secret, type SandboxNetworkOpts } from "e2b";
import { SEARCH_KEY_SECRET, SEARCH_LOG_FILE } from "./constants.js";
import { billedSearches, sandboxNetwork } from "./utils.js";

class Commands {
  public async network(): Promise<SandboxNetworkOpts> {
    if (!(await Secret.exists(SEARCH_KEY_SECRET))) {
      throw new Error(
        `E2B holds no secret named ${SEARCH_KEY_SECRET}: store the search key with pnpm secrets:sync`,
      );
    }

    return sandboxNetwork();
  }

  public async searches(workspace: Workspace) {
    const log = await WorkspaceCommands.readText(
      workspace.sandbox,
      SEARCH_LOG_FILE,
    ).catch(() => "");

    return billedSearches(log);
  }

  public async clearSearches(workspace: Workspace) {
    await WorkspaceCommands.write(workspace.sandbox, [
      { path: SEARCH_LOG_FILE, data: "" },
    ]);
  }
}

export const SandboxCommands = new Commands();
