import type {
  AdapterOptions,
  DatadogConfig,
  ProviderFetch,
} from "../../telemetry/types.js";
import { datadogApiUrl, postJson } from "../../telemetry/utils.js";
import type {
  DatadogLog,
  DatadogLogAttributes,
  DatadogLogsListResponse,
  LogAdapter,
  LogRecord,
  LogSearch,
} from "../types.js";
import { assertValidSearch } from "../utils.js";

const toDatadogQuery = ({ query, traceId }: LogSearch) =>
  [query && `(${query})`, traceId && `trace_id:${traceId}`]
    .filter(Boolean)
    .join(" ") || "*";

const traceIdOf = ({ trace_id, dd }: DatadogLogAttributes) => {
  const traceId = trace_id ?? dd?.trace_id;

  return traceId === undefined ? undefined : String(traceId);
};

const toLogRecord = ({
  id,
  attributes: { timestamp, message, status, service, host, tags, attributes },
}: DatadogLog): LogRecord => ({
  id,
  timestamp: new Date(timestamp),
  message: message ?? "",
  level: status,
  service,
  traceId: traceIdOf(attributes ?? {}),
  attributes: { ...attributes, host, tags },
});

export class DatadogLogAdapter implements LogAdapter {
  private readonly fetch: ProviderFetch;

  private readonly config: DatadogConfig;

  public constructor({ fetch, config }: AdapterOptions<DatadogConfig>) {
    this.fetch = fetch;
    this.config = config;
  }

  public async search(search: LogSearch) {
    assertValidSearch(search);

    const { data } = await postJson<DatadogLogsListResponse>(
      this.fetch,
      datadogApiUrl(this.config, "/api/v2/logs/events/search"),
      {
        filter: {
          query: toDatadogQuery(search),
          from: String(search.from.getTime()),
          to: String(search.to.getTime()),
        },
        sort: "-timestamp",
        page: { limit: search.limit },
      },
    );

    return data.map(toLogRecord);
  }
}
