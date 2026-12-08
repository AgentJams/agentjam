import type { AdapterOptions, ProviderFetch } from "../../telemetry/types.js";
import { postJson } from "../../telemetry/utils.js";
import { POSTHOG_EMPTY_TRACE_ID } from "../constants.js";
import type {
  LogAdapter,
  LogRecord,
  LogSearch,
  PostHogConfig,
  PostHogLogEntry,
  PostHogLogsQueryResponse,
} from "../types.js";
import { assertValidSearch } from "../utils.js";

const toLogsQuery = ({ query, traceId, from, to, limit }: LogSearch) => ({
  dateRange: { date_from: from.toISOString(), date_to: to.toISOString() },
  orderBy: "latest",
  limit,
  ...(query && { searchTerm: query }),
  ...(traceId && {
    filterGroup: [
      { key: "trace_id", type: "log", operator: "exact", value: traceId },
    ],
  }),
});

const toLogRecord = ({
  uuid,
  timestamp,
  body,
  severity_text,
  trace_id,
  attributes,
  resource_attributes,
}: PostHogLogEntry): LogRecord => ({
  id: uuid,
  timestamp: new Date(timestamp),
  message: body,
  level: severity_text,
  service: resource_attributes["service.name"],
  traceId: POSTHOG_EMPTY_TRACE_ID.test(trace_id) ? undefined : trace_id,
  attributes: { ...resource_attributes, ...attributes },
});

export class PostHogLogAdapter implements LogAdapter {
  private readonly fetch: ProviderFetch;

  private readonly config: PostHogConfig;

  public constructor({ fetch, config }: AdapterOptions<PostHogConfig>) {
    this.fetch = fetch;
    this.config = config;
  }

  public async search(search: LogSearch) {
    assertValidSearch(search);

    const { results } = await postJson<PostHogLogsQueryResponse>(
      this.fetch,
      new URL(
        `/api/projects/${this.config.projectId}/logs/query/`,
        this.config.host,
      ),
      { query: toLogsQuery(search) },
    );

    return results.map(toLogRecord);
  }
}
