import type { BilledTask } from "@agentjam/lib-harness";
import { SearchServices } from "../search/services.js";
import { DOMAIN_CANDIDATES } from "./constants.js";
import { domainFromUrl, isNonCompanyDomain } from "./utils.js";

class Services {
  public async resolveDomain(
    company: string,
    task: BilledTask,
  ): Promise<string | undefined> {
    const hits = await SearchServices.search(
      `${company} official website`,
      { category: "company", numResults: DOMAIN_CANDIDATES },
      task,
    );

    return hits
      .map((hit) => domainFromUrl(hit.url))
      .find((domain) => domain !== undefined && !isNonCompanyDomain(domain));
  }
}

export const CompanyServices = new Services();
