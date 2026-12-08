import type { IncomingTask } from "@agentjam/sdk";
import { PeopleServices } from "../people/services.js";
import { REFRESH_REPORT_NAME } from "./constants.js";
import {
  refreshReportSchema,
  type RefreshContext,
  type RefreshReport,
  type RefreshRequest,
} from "./types.js";
import { compareLists } from "./utils.js";

class Services {
  public async refresh(
    { query, limit }: RefreshRequest,
    { task }: RefreshContext,
  ): Promise<RefreshReport> {
    const previous = await this.previousReport(task);
    const people = await PeopleServices.search(query, limit, task);

    const changes =
      previous === null
        ? { added: [], removed: [], updated: [] }
        : compareLists(previous.people, people);

    return {
      checkedAt: new Date().toISOString(),
      query,
      people,
      changed: Object.values(changes).some((changed) => changed.length > 0),
      ...changes,
      previousCheckedAt: previous?.checkedAt ?? null,
    };
  }

  private async previousReport(
    task: IncomingTask,
  ): Promise<RefreshReport | null> {
    const recalled = (await task.lastRun())?.artifacts.find(
      ({ name }) => name === REFRESH_REPORT_NAME,
    );

    // INVARIANT: a report the recap cut short can't be compared with, so the run is treated as the schedule's first.
    if (recalled?.type !== "text" || recalled.truncated) return null;

    try {
      const parsed = refreshReportSchema.safeParse(JSON.parse(recalled.text));

      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}

export const RefreshServices = new Services();
