import type { BilledTask } from "@agentjam/lib-harness";
import { SearchServices } from "../search/services.js";
import { PROFILE_CANDIDATES } from "./constants.js";
import type { PersonProfile, PersonQuery } from "./types.js";
import { mentionsCompany, namesMatch, profileFromHit } from "./utils.js";

class Services {
  public async search(
    query: string,
    limit: number,
    task: BilledTask,
  ): Promise<PersonProfile[]> {
    const hits = await SearchServices.search(
      query,
      { category: "people", numResults: limit },
      task,
    );

    return hits.map(profileFromHit).filter((profile) => profile !== undefined);
  }

  public async findProfile(
    person: PersonQuery,
    task: BilledTask,
  ): Promise<PersonProfile | undefined> {
    const query = [person.name, person.title, person.company, person.location]
      .filter(Boolean)
      .join(" ");

    const candidates = (
      await this.search(query, PROFILE_CANDIDATES, task)
    ).filter((profile) => namesMatch(person.name, profile.name));

    const { company } = person;

    return (
      (company &&
        candidates.find((profile) => mentionsCompany(profile, company))) ||
      candidates[0]
    );
  }
}

export const PeopleServices = new Services();
