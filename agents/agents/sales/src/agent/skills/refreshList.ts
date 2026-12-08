import { accept, isIntervalAtLeast, reject } from "@agentjam/sdk";
import { z } from "zod";
import { MIN_REFRESH_INTERVAL_MINUTES } from "../../refresh/constants.js";
import { RefreshServices } from "../../refresh/services.js";
import {
  DEFAULT_PEOPLE_RESULTS,
  LISTED_PERSON_FORMAT,
  MARKUP_BPS,
  MAX_PEOPLE_RESULTS,
  REFRESH_LIST_MIN_AUTHORIZED_CENTS,
  REFRESH_LIST_SKILL,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { describeSkill, resultArtifact } from "../utils.js";

const refreshListInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .describe(
      'The saved search: a semantic description of the people to find, such as "heads of RevOps at Series B fintech startups"',
    ),
  limit: z
    .int()
    .min(1)
    .max(MAX_PEOPLE_RESULTS)
    .default(DEFAULT_PEOPLE_RESULTS)
    .describe("The most people each run lists"),
});

export const refreshList = defineSkill({
  name: REFRESH_LIST_SKILL,
  description: describeSkill({
    name: REFRESH_LIST_SKILL,
    summary:
      "Finds the LinkedIn profiles of people matching a semantic query, without enriching them, and " +
      "keeps that list up to date. A one-off task lists who the search returns, with nothing marked as " +
      "changed, to preview a search before paying for enrichment. Schedule it with a cron, at most every " +
      `${MIN_REFRESH_INTERVAL_MINUTES} minutes, to re-run the saved search and report what changed since ` +
      "the schedule's previous run: who is new, who the search no longer returns, and whose title or " +
      "company changed. A schedule's first run lists the people with nothing marked as changed.",
    result:
      `{"checkedAt","query","people":[${LISTED_PERSON_FORMAT}],"changed":true|false,"added":[...],"removed":[...],` +
      '"updated":[{"name","linkedinUrl","was":{"title","company"},"now":{"title","company"}}],"previousCheckedAt"}',
  }),
  input: refreshListInputSchema,
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: REFRESH_LIST_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  consider: ({ cron }) => {
    if (
      cron !== undefined &&
      !isIntervalAtLeast(cron, MIN_REFRESH_INTERVAL_MINUTES * 60_000)
    ) {
      return reject(
        `"${REFRESH_LIST_SKILL}" runs at most every ${MIN_REFRESH_INTERVAL_MINUTES} minutes, but "${cron.expression}" ` +
          'runs more often. Use a cron such as "0 9 * * 1".',
      );
    }

    return accept();
  },
  perform: async (task) =>
    resultArtifact(
      REFRESH_LIST_SKILL,
      await RefreshServices.refresh(task.input, { task }),
    ),
});
