import { MAX_LOG_LIMIT, TRACE_ID_PATTERN } from "./constants.js";
import type { LogAdapter, LogRecord, LogSearch } from "./types.js";

export const assertValidSearch = ({ traceId, from, to, limit }: LogSearch) => {
  if (from >= to) {
    throw new RangeError("A log search's from must be before its to");
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOG_LIMIT) {
    throw new RangeError(
      `A log search's limit must be a whole number from 1 to ${MAX_LOG_LIMIT}`,
    );
  }

  if (traceId !== undefined && !TRACE_ID_PATTERN.test(traceId)) {
    throw new RangeError(`"${traceId}" isn't a trace id`);
  }
};

export const logKey = ({ id, timestamp, service, message }: LogRecord) =>
  // INVARIANT: a provider's id tells two logs apart when it has one. Without it, two logs with the
  // same time, service and message count as one, which only loses an exact repeat.
  id ?? `${timestamp.getTime()}|${service ?? ""}|${message}`;

const oldestFirst = (records: LogRecord[]) =>
  records.toSorted((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

export const pullLogs = async (
  adapter: LogAdapter,
  search: Omit<LogSearch, "limit">,
  signal: AbortSignal,
  maxPages: number,
) => {
  const records = new Map<string, LogRecord>();
  let to = search.to;

  for (let page = 0; page < maxPages; page++) {
    signal.throwIfAborted();

    const batch = await adapter.search({ ...search, to, limit: MAX_LOG_LIMIT });
    const before = records.size;

    batch.forEach((record) => records.set(logKey(record), record));

    const complete = batch.length < MAX_LOG_LIMIT;

    if (complete || records.size === before) {
      return { records: oldestFirst([...records.values()]), complete };
    }

    // WARNING: providers disagree on whether `to` is inclusive, so the next page starts just after
    // the oldest log read and the logs that come back twice are dropped by their key.
    to = new Date(
      Math.min(...batch.map(({ timestamp }) => timestamp.getTime())) + 1,
    );
  }

  return { records: oldestFirst([...records.values()]), complete: false };
};
