import { LABELED_ISSUE_KEY_PREFIX, SHORT_SHA_LENGTH } from "./constants.js";
import type { RecentFirings, TriggerLimit } from "./types.js";

export const limitReached = (
  { perHour, perDay, subjectCooldownMs }: TriggerLimit,
  { lastHour, lastDay, subjectFiredAt }: RecentFirings,
  now: number,
) => {
  if (
    subjectFiredAt !== undefined &&
    now - subjectFiredAt.getTime() < subjectCooldownMs
  ) {
    return `it already started a run within ${subjectCooldownMs / 60_000} minutes`;
  }

  if (lastHour >= perHour) {
    return `the repository's limit is ${perHour} an hour`;
  }

  return lastDay >= perDay
    ? `the repository's limit is ${perDay} a day`
    : undefined;
};

export const shortSha = (sha: string) => sha.slice(0, SHORT_SHA_LENGTH);

export const isSameRepository = (one: string, other: string) =>
  one.toLowerCase() === other.toLowerCase();

export const labeledIssueEventKey = (repositoryId: number, label: string) =>
  `${LABELED_ISSUE_KEY_PREFIX}:${repositoryId}:${label.toLowerCase()}`;
