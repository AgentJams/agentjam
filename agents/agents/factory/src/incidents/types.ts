import type { IncomingTask, TriggerEvent } from "@agentjam/sdk";
import type { Types } from "mongoose";
import { z } from "zod";
import type { Confidence } from "../coder/types.js";
import type { INCIDENT_SOURCES, INCIDENT_STATUSES } from "./constants.js";
import type { Incident } from "./models.js";

export type IncidentSource = (typeof INCIDENT_SOURCES)[number];

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export type IncidentRecord = Incident & { _id: Types.ObjectId };

/** A run of a trigger schedule, with the data its trigger's `event` schema parsed. */
export type TriggeredTask<Data> = IncomingTask<
  unknown,
  TriggerEvent<Data> & { data: Data }
>;

export interface IncidentReport {
  principal: string;
  repository: string;
  source: IncidentSource;
  sourceKey: string;
  title: string;
  evidence: string;
  /** The hash of the report's stack trace, when it has one, which reports of the same bug share. */
  fingerprint?: string | undefined;
  /** The type of the error the stack trace is of, such as TypeError, which its logs can be searched by. */
  errorType?: string | undefined;
  /** Identifies the alert rule and labels that fired, when an alert reported it, which each re-fire shares. */
  alertKey?: string | undefined;
}

export type Triage =
  | { kind: "new"; incident: IncidentRecord }
  | { kind: "repeat"; incident: IncidentRecord }
  | { kind: "duplicate"; incident: IncidentRecord };

export interface IncidentUpdate {
  status?: IncidentStatus;
  rootCause?: string;
  confidence?: Confidence;
  issueUrl?: string;
  pullRequestUrl?: string;
  failure?: string;
  lastReportedAt?: Date;
  mergedAt?: Date;
  verifiedAt?: Date;
  recurredAt?: Date;
  observabilityPullRequestUrl?: string;
}

export const duplicateCheckSchema = z.object({
  duplicateOf: z
    .string()
    .nullable()
    .describe(
      "The id of the listed incident the new report describes, or null when it describes none of them",
    ),
  reason: z.string().describe("Why, in one sentence"),
});

export type DuplicateCheck = z.infer<typeof duplicateCheckSchema>;

export const incidentReferenceSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    "The incident: its incident id, or the link of its issue or pull request, as the factory's reports give " +
      "them. Leave out for the repository's latest incident",
  );
