import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import type { IncidentRecord, IncidentStatus } from "../incidents/types.js";
import { DEFAULT_DIGEST_DAYS, MAX_DIGEST_DAYS } from "./constants.js";

export const digestInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe("The GitHub repository whose incidents to digest, as owner/name"),
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_DIGEST_DAYS)
    .default(DEFAULT_DIGEST_DAYS)
    .describe(
      "How many days the first digest covers. Each later digest covers the time since the one before it, " +
        `up to ${MAX_DIGEST_DAYS} days`,
    ),
});

export type DigestInput = z.output<typeof digestInputSchema>;

export interface DigestScope {
  principal: string;
  repository: string;
}

/** What a digest keeps of a group of incidents, to tell the next digest what changed. */
export interface StoredGroup {
  key: string;
  incidents: number;
  reports: number;
  status: IncidentStatus;
  recurring: boolean;
  noisy: boolean;
}

/** The incidents of one problem: those sharing a fingerprint, or, without one, a source and a title. */
export interface IncidentGroup extends StoredGroup {
  title: string;
  fingerprint: string | undefined;
  latest: IncidentRecord;
}

export type GroupKind = "recurring" | "noisy";

/** A group that is new to a digest or differs from the digest before, with what that digest held of it. */
export interface GroupChange {
  group: IncidentGroup;
  before: StoredGroup | undefined;
}

export interface DigestPeriod {
  from: Date;
  to: Date;
  /** Whether the period starts at the digest before this one, rather than `days` back. */
  sincePrevious: boolean;
}

/** One thing that happens to incidents, counted in a digest's period and in the period before it. */
export interface Trend {
  label: string;
  /** The chart series the counts are drawn as. */
  series: string;
  at: (incident: IncidentRecord) => Date | undefined;
}

export interface TrendCount {
  label: string;
  current: number;
  previous: number;
}

export interface DigestChart {
  image: Uint8Array | undefined;
  note: string;
}

export interface DigestFindings {
  repository: string;
  period: DigestPeriod;
  first: boolean;
  recurring: GroupChange[];
  noisy: GroupChange[];
  trends: TrendCount[];
}
