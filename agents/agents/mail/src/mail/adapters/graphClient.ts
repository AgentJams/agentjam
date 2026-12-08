import {
  GRAPH_BATCH_SIZE,
  GRAPH_MAX_ATTEMPTS,
  GRAPH_PREFERENCES,
  GRAPH_ROOT_URL,
} from "../constants.js";
import type {
  GraphBatchRequest,
  GraphBatchResponse,
  GraphMessage,
  GraphPage,
} from "../types.js";
import { retryDelayMs } from "../utils.js";

export class GraphError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const sleep = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const isThrottled = (status: number) => status === 429 || status === 503;

/** Calls Microsoft Graph as the account an access token belongs to, addressing messages by their immutable ids. */
export class GraphClient {
  public constructor(
    private readonly accessToken: string,
    private readonly rootUrl = GRAPH_ROOT_URL,
  ) {}

  public async get<Body>(path: string, query: Record<string, string> = {}) {
    const response = await this.request(this.urlOf(path, query));

    return response.json() as Promise<Body>;
  }

  public async getText(path: string) {
    return (await this.request(this.urlOf(path))).text();
  }

  public async post<Body>(path: string, body: unknown = {}) {
    const response = await this.request(this.urlOf(path), {
      method: "POST",
      body: JSON.stringify(body),
    });

    return response.json() as Promise<Body>;
  }

  public async act(path: string) {
    await this.request(this.urlOf(path), { method: "POST" });
  }

  public async patch(path: string, body: unknown) {
    await this.request(this.urlOf(path), {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  public async allPages(url: string, query: Record<string, string> = {}) {
    const items: GraphMessage[] = [];
    let next: string | undefined = this.urlOf(url, query);
    let deltaLink: string | undefined;

    while (next !== undefined) {
      const page = (await (
        await this.request(next)
      ).json()) as GraphPage<GraphMessage>;

      items.push(...page.value);
      next = page["@odata.nextLink"];
      deltaLink = page["@odata.deltaLink"] ?? deltaLink;
    }

    return { items, deltaLink };
  }

  public async page(url: string, query: Record<string, string> = {}) {
    const page = await this.get<GraphPage<GraphMessage>>(url, query);

    return { items: page.value, nextLink: page["@odata.nextLink"] };
  }

  public async batch(
    requests: Omit<GraphBatchRequest, "id">[],
    tolerated: number[] = [],
  ) {
    const responses: GraphBatchResponse[] = [];

    for (let start = 0; start < requests.length; start += GRAPH_BATCH_SIZE) {
      const chunk = requests
        .slice(start, start + GRAPH_BATCH_SIZE)
        .map((request, index) => ({ ...request, id: String(index) }));

      const answered = await this.sendBatch(chunk, tolerated);

      responses.push(...chunk.map(({ id }) => answered.get(id)!));
    }

    return responses;
  }

  private async sendBatch(
    requests: GraphBatchRequest[],
    tolerated: number[],
    attempt = 1,
  ): Promise<Map<string, GraphBatchResponse>> {
    const { responses } = await this.post<{ responses: GraphBatchResponse[] }>(
      "/$batch",
      {
        requests: requests.map((request) => ({
          ...request,
          headers: {
            prefer: GRAPH_PREFERENCES,
            ...(request.body !== undefined && {
              "content-type": "application/json",
            }),
          },
        })),
      },
    );

    const throttled = responses.filter(({ status }) => isThrottled(status));

    const failed = responses.find(
      ({ status }) =>
        status >= 400 && !isThrottled(status) && !tolerated.includes(status),
    );

    if (failed !== undefined) {
      const request = requests.find(({ id }) => id === failed.id);

      throw new GraphError(
        failed.status,
        `Microsoft Graph refused ${request?.method} ${request?.url} (status ${failed.status}): ${JSON.stringify(failed.body)}`,
      );
    }

    const answered = new Map(
      responses
        .filter(({ status }) => !isThrottled(status))
        .map((response) => [response.id, response]),
    );

    if (throttled.length === 0) {
      return answered;
    }

    if (attempt >= GRAPH_MAX_ATTEMPTS) {
      throw new GraphError(429, "Microsoft Graph kept throttling a batch");
    }

    await sleep(
      Math.max(
        ...throttled.map(({ headers }) =>
          retryDelayMs(headers?.["Retry-After"]),
        ),
      ),
    );

    const retried = new Set(throttled.map(({ id }) => id));

    const answeredLater = await this.sendBatch(
      requests.filter(({ id }) => retried.has(id)),
      tolerated,
      attempt + 1,
    );

    return new Map([...answered, ...answeredLater]);
  }

  private urlOf(path: string, query: Record<string, string> = {}) {
    const url = new URL(
      /^https?:\/\//.test(path) ? path : `${this.rootUrl}${path}`,
    );

    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }

    return url.toString();
  }

  private async request(
    url: string,
    init: RequestInit = {},
    attempt = 1,
  ): Promise<Response> {
    const response = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        "content-type": "application/json",
        prefer: GRAPH_PREFERENCES,
      },
    });

    if (isThrottled(response.status) && attempt < GRAPH_MAX_ATTEMPTS) {
      await sleep(retryDelayMs(response.headers.get("retry-after")));

      return this.request(url, init, attempt + 1);
    }

    if (!response.ok) {
      throw new GraphError(
        response.status,
        `Microsoft Graph refused ${init.method ?? "GET"} ${new URL(url).pathname} (status ${response.status}): ${await response.text()}`,
      );
    }

    return response;
  }
}
