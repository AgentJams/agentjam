import type { BilledTask, Workspace } from "@agentjam/lib-harness";
import { SearchServices } from "../search/services.js";
import { LeadCommands } from "./commands.js";
import type { SavedSearch, SearchRequest } from "./types.js";
import { leadFromHit, searchFile } from "./utils.js";

class Services {
  public async search(
    workspace: Workspace,
    { index, query, limit }: SearchRequest,
    task: BilledTask,
  ): Promise<SavedSearch> {
    const hits = await SearchServices.search(
      query,
      { category: "people", numResults: limit },
      task,
    );

    const leads = hits
      .map((hit) => leadFromHit(hit, query))
      .filter((lead) => lead !== undefined);

    const file = searchFile(index, query);

    if (leads.length > 0) await LeadCommands.writeRows(workspace, file, leads);

    return { file, leads };
  }
}

export const LeadServices = new Services();
