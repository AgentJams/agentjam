import { isDeepStrictEqual } from "node:util";
import { MAX_KEPT_RUNS, MONITOR_STATE_VERSION } from "./constants.js";
import type {
  ChangedValue,
  MonitorReport,
  MonitorState,
  Previous,
  Values,
} from "./types.js";

export const changedValues = (before: Values, after: Values): ChangedValue[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((name) => !isDeepStrictEqual(before[name], after[name]))
    .map((name) => ({ name, before: before[name], after: after[name] }));

export const changeLine = ({ name, before, after }: ChangedValue) =>
  `${name}: ${before === undefined ? "not reported" : JSON.stringify(before)} -> ${after === undefined ? "no longer reported" : JSON.stringify(after)}`;

export const nextState = (
  report: MonitorReport,
  info: string,
  values: Values,
  previous: Previous | undefined,
): MonitorState => ({
  version: MONITOR_STATE_VERSION,
  urls: report.urls,
  info,
  report,
  runs: [
    { checkedAt: report.checkedAt, values },
    ...(previous?.runs ?? []),
  ].slice(0, MAX_KEPT_RUNS),
});
