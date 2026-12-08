import type { BilledTask } from "@agentjam/lib-harness";
import { Exa } from "exa-js";
import { SEARCH_TEXT_MAX_CHARACTERS } from "./constants.js";
import type { SearchHit, SearchOptions } from "./types.js";

const exaClient = new Exa(process.env.EXA_API_KEY);

class Services {
  public async search(
    query: string,
    options: SearchOptions,
    task: BilledTask,
  ): Promise<SearchHit[]> {
    const response = await exaClient.search(query, {
      ...options,
      contents: { text: { maxCharacters: SEARCH_TEXT_MAX_CHARACTERS } },
    });

    task.incrementCost((response.costDollars?.total ?? 0) * 100);

    return response.results.map(({ title, url, text, entities }) => ({
      title: title ?? "",
      url,
      text,
      person: entities?.find((entity) => entity.type === "person")?.properties,
    }));
  }
}

export const SearchServices = new Services();
