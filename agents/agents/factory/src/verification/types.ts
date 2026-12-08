import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import {
  incidentReferenceSchema,
  type IncidentRecord,
} from "../incidents/types.js";
import { logChoiceSchema } from "../logs/types.js";
import {
  DEFAULT_SETTLE_MINUTES,
  DEFAULT_WATCH_DAYS,
  MAX_SETTLE_MINUTES,
  MAX_WATCH_DAYS,
} from "./constants.js";

export const verifyFixInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe("The GitHub repository whose fixes to verify, as owner/name"),
  incident: incidentReferenceSchema.describe(
    "One incident to verify: its incident id, or the link of its issue or pull request. Leave out to verify " +
      "every fix of the repository that is still being watched",
  ),
  logs: logChoiceSchema.optional(),
  watchDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_WATCH_DAYS)
    .default(DEFAULT_WATCH_DAYS)
    .describe(
      "How many days after its merge a fix is watched before it counts as verified",
    ),
  settleMinutes: z
    .number()
    .int()
    .min(0)
    .max(MAX_SETTLE_MINUTES)
    .default(DEFAULT_SETTLE_MINUTES)
    .describe(
      "How long a merged fix takes to reach production. Errors seen before then don't count as a recurrence",
    ),
});

export type VerifyFixInput = z.output<typeof verifyFixInputSchema>;

export type Verdict =
  | "skipped"
  | "waiting"
  | "abandoned"
  | "settling"
  | "holding"
  | "verified"
  | "recurred";

/** What tells an incident's error apart in logs: the hash of its stack trace, and the error's type to search by. */
export interface ErrorSignature {
  fingerprint: string;
  errorType: string | undefined;
}

/** What the logs since a fix showed of its error: how many carry the incident's fingerprint. */
export interface Recount {
  count: number;
  /** Whether every log the search matched was read, so the count is the whole count. */
  complete: boolean;
}

export interface Verification {
  incident: IncidentRecord;
  verdict: Verdict;
  /** What was found, and what was done about it, each a sentence. */
  notes: string[];
}
