import type { Deploy, ErrorEvent } from "../investigation/types.js";
import { MAX_SHOWN_FRAMES, NEXT_PAGE_LINK } from "./constants.js";
import type {
  SentryEvent,
  SentryException,
  SentryFrame,
  SentryIssueEvent,
  SentryRelease,
} from "./types.js";

export const nextCursor = (link: string | null) =>
  NEXT_PAGE_LINK.exec(link ?? "")?.[1];

export const toErrorEvent = ({
  eventID,
  dateCreated,
  title,
  message,
  platform,
  culprit,
  tags,
}: SentryIssueEvent): ErrorEvent => {
  const byKey = Object.fromEntries(
    (tags ?? []).map(({ key, value }) => [key, value]),
  );

  return {
    id: eventID,
    timestamp: new Date(dateCreated),
    title,
    message: message || undefined,
    release: byKey.release,
    environment: byKey.environment,
    platform: platform ?? undefined,
    culprit: culprit ?? undefined,
    tags: byKey,
  };
};

export const toDeploy = ({
  version,
  dateCreated,
  dateReleased,
  url,
  lastDeploy,
}: SentryRelease): Deploy => ({
  version,
  // INVARIANT: a release counts as deployed when its last deploy finished, or, for a project that
  // records no deploys, when it was released or created.
  deployedAt: new Date(lastDeploy?.dateFinished ?? dateReleased ?? dateCreated),
  environment: lastDeploy?.environment ?? undefined,
  url: lastDeploy?.url ?? url ?? undefined,
  source: "sentry",
});

const frameLocation = ({
  filename,
  absPath,
  module,
  lineNo,
  colNo,
}: SentryFrame) =>
  [filename ?? absPath ?? module ?? "<unknown>", lineNo, colNo]
    .filter((part) => part !== undefined && part !== null)
    .join(":");

const renderException = ({ type, value, stacktrace }: SentryException) => {
  const frames = (stacktrace?.frames ?? []).toReversed();
  const shown = frames.slice(0, MAX_SHOWN_FRAMES);

  return [
    `${type ?? "Error"}: ${value ?? ""}`.trim(),
    ...shown.map(
      (frame) =>
        `  at ${frame.function ?? "<anonymous>"} (${frameLocation(frame)})${frame.inApp ? "" : " [library]"}`,
    ),
    ...(frames.length > shown.length
      ? [`  ... ${frames.length - shown.length} more frames`]
      : []),
  ].join("\n");
};

export const renderStackTrace = ({ entries, message }: SentryEvent) => {
  const exceptions = entries
    .filter(({ type }) => type === "exception")
    .flatMap(({ data }) => data.values ?? []);

  return exceptions.length === 0
    ? (message ?? "The event has no stack trace.")
    : exceptions.toReversed().map(renderException).join("\n\nCaused by:\n");
};
