import type { FeedbackComment, ReviewState } from "../github/types.js";
import {
  IDLE_WATCH_MS,
  RECONCILE_INTERVAL_MS,
  REPLY_MARKER,
  REVIEW_QUIET_MS,
} from "./constants.js";
import type {
  ReviewFeedback,
  WatchEnding,
  WatchProgress,
  WatchStep,
} from "./types.js";

export const withMarker = (body: string) => `${body.trim()}\n\n${REPLY_MARKER}`;

export const pendingFeedback = (
  { threads, reviews }: ReviewState,
  handled: Set<string>,
  includeBots: boolean,
): ReviewFeedback => {
  const isNew = ({ id, body, isBot }: FeedbackComment) =>
    !handled.has(id) && !body.includes(REPLY_MARKER) && (includeBots || !isBot);

  return {
    threads: threads.filter(
      ({ isResolved, comments }) => !isResolved && comments.some(isNew),
    ),
    reviews: reviews.filter((review) => review.body.trim() && isNew(review)),
  };
};

export const hasFeedback = ({ threads, reviews }: ReviewFeedback) =>
  threads.length > 0 || reviews.length > 0;

export const feedbackCommentIds = ({ threads, reviews }: ReviewFeedback) => [
  ...threads.flatMap(({ comments }) => comments.map(({ id }) => id)),
  ...reviews.map(({ id }) => id),
];

export const latestFeedbackMs = ({ threads, reviews }: ReviewFeedback) =>
  Math.max(
    ...[...threads.flatMap(({ comments }) => comments), ...reviews].map(
      ({ createdAt }) => Date.parse(createdAt),
    ),
  );

export const nextWatchStep = (
  state: ReviewState,
  feedback: ReviewFeedback,
  { round, activeAt }: WatchProgress,
  maxRounds: number,
  now: number,
): WatchStep => {
  if (state.status !== "OPEN") {
    return {
      action: "end",
      ending: state.status === "MERGED" ? "merged" : "closed",
    };
  }

  if (round >= maxRounds) {
    return { action: "end", ending: "rounds" };
  }

  if (!hasFeedback(feedback)) {
    return now - activeAt.getTime() >= IDLE_WATCH_MS
      ? { action: "end", ending: "idle" }
      : { action: "wait", nextCheckAt: new Date(now + RECONCILE_INTERVAL_MS) };
  }

  const quietAtMs = latestFeedbackMs(feedback) + REVIEW_QUIET_MS;

  return quietAtMs <= now
    ? { action: "round" }
    : { action: "wait", nextCheckAt: new Date(quietAtMs) };
};

export const pullRequestUrl = (repository: string, pullRequest: number) =>
  `https://github.com/${repository}/pull/${pullRequest}`;

export const watchEndingText = (ending: WatchEnding, maxRounds: number) => {
  switch (ending) {
    case "merged":
      return "The pull request was merged.";

    case "closed":
      return "The pull request was closed.";

    case "idle":
      return "A week went by without new review feedback.";

    case "rounds":
      return `Addressed the most rounds this schedule allows, ${maxRounds}.`;

    default: {
      const unhandled: never = ending;

      return unhandled;
    }
  }
};
