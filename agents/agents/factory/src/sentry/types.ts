import type { SentryRegion } from "@agentjam/sdk/sentry";
import type { DeploySource } from "../investigation/types.js";

export interface SentryIssueReference {
  region: SentryRegion;
  organization: string;
  issueId: string;
}

export interface SentryIssue {
  id: string;
  shortId: string;
  title: string;
  culprit: string | null;
  permalink: string;
  level: string;
  firstSeen: string;
  count: string;
  project?: { id: string; slug: string } | undefined;
}

export interface SentryProjectReference {
  region: SentryRegion;
  organization: string;
  /** The project's slug. */
  project: string;
}

export interface SentryTimeRange {
  from: Date;
  to: Date;
}

/** What a deploy watch reads a Sentry project through: its releases as deploys, and its error count in a time range. */
export interface SentryProjectSources {
  deploys: DeploySource;
  countErrors: (range: SentryTimeRange) => Promise<number>;
}

export interface SentryProject {
  id: string;
  slug: string;
}

/** The rows of an events query, such as one row holding a count. */
export interface SentryEventsTable {
  data: Record<string, unknown>[];
}

/** One page of a Sentry list, and the cursor of the page after it when there is one. */
export interface SentryPage<Rows> {
  rows: Rows;
  next: string | undefined;
}

export interface SentryTag {
  key: string;
  value: string;
}

/** An event as an issue's event list returns it, without the stack trace the latest event carries. */
export interface SentryIssueEvent {
  eventID: string;
  dateCreated: string;
  title: string;
  message?: string | null;
  platform?: string | null;
  culprit?: string | null;
  tags?: SentryTag[] | null;
}

export interface SentryDeploy {
  environment?: string | null;
  dateFinished?: string | null;
  url?: string | null;
}

export interface SentryRelease {
  version: string;
  dateCreated: string;
  dateReleased?: string | null;
  url?: string | null;
  lastDeploy?: SentryDeploy | null;
}

export interface SentryFrame {
  filename?: string | null;
  absPath?: string | null;
  module?: string | null;
  function?: string | null;
  lineNo?: number | null;
  colNo?: number | null;
  inApp?: boolean | null;
}

export interface SentryException {
  type: string | null;
  value: string | null;
  stacktrace?: { frames: SentryFrame[] } | null;
}

export interface SentryEntry {
  type: string;
  data: { values?: SentryException[] };
}

export interface SentryEvent {
  eventID: string;
  message?: string;
  entries: SentryEntry[];
}
