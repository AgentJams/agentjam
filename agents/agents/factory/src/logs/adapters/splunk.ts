import type { AdapterOptions, ProviderFetch } from "../../telemetry/types.js";
import { requestJson } from "../../telemetry/utils.js";
import {
  SPLUNK_COMMAND_CHARACTERS,
  SPLUNK_INTERNAL_FIELD_PREFIX,
  SPLUNK_LEVEL_FIELDS,
  SPLUNK_QUOTED_STRING,
  SPLUNK_SEARCH_PATH,
} from "../constants.js";
import type {
  LogAdapter,
  LogRecord,
  LogSearch,
  SplunkConfig,
  SplunkResult,
  SplunkSearchResults,
} from "../types.js";
import { assertValidSearch } from "../utils.js";

const firstValue = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

const epochSeconds = (date: Date) => (date.getTime() / 1000).toFixed(3);

const assertSearchTermsOnly = (query: string) => {
  // INVARIANT: a query stays search terms of one `search` command, so it can't pipe into or
  // subsearch commands with side effects, such as delete, outputlookup or sendemail.
  if (SPLUNK_COMMAND_CHARACTERS.test(query.replace(SPLUNK_QUOTED_STRING, ""))) {
    throw new RangeError(
      "A Splunk log search takes search terms only, without pipes, subsearches or macros",
    );
  }
};

const toSplunkSearch = (
  { query, traceId, limit }: LogSearch,
  index: string | undefined,
) =>
  [
    "search",
    index && `index=${index}`,
    query && `(${query})`,
    traceId && `"${traceId}"`,
    `| head ${limit}`,
  ]
    .filter(Boolean)
    .join(" ");

const toLogRecord = (result: SplunkResult): LogRecord => ({
  id: firstValue(result._cd),
  timestamp: new Date(firstValue(result._time) ?? 0),
  message: firstValue(result._raw) ?? "",
  level: SPLUNK_LEVEL_FIELDS.map((field) => firstValue(result[field])).find(
    (level) => level !== undefined,
  ),
  service: firstValue(result.service),
  traceId: firstValue(result.trace_id),
  attributes: Object.fromEntries(
    Object.entries(result).filter(
      ([name]) => !name.startsWith(SPLUNK_INTERNAL_FIELD_PREFIX),
    ),
  ),
});

export class SplunkLogAdapter implements LogAdapter {
  private readonly fetch: ProviderFetch;

  private readonly config: SplunkConfig;

  public constructor({ fetch, config }: AdapterOptions<SplunkConfig>) {
    this.fetch = fetch;
    this.config = config;
  }

  public async search(search: LogSearch) {
    assertValidSearch(search);

    if (search.query !== undefined) {
      assertSearchTermsOnly(search.query);
    }

    const { results } = await requestJson<SplunkSearchResults>(
      this.fetch,
      new URL(SPLUNK_SEARCH_PATH, this.config.baseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          search: toSplunkSearch(search, this.config.index),
          exec_mode: "oneshot",
          earliest_time: epochSeconds(search.from),
          latest_time: epochSeconds(search.to),
          count: String(search.limit),
          output_mode: "json",
        }).toString(),
      },
    );

    return results.map(toLogRecord);
  }
}
