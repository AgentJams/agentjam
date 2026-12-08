import {
  GRAFANA_MATCHER,
  GRAFANA_MATCHER_SEPARATORS,
  MAX_ERROR_BODY_CHARS,
  MAX_METRIC_POINTS,
  MIN_METRIC_STEP_SECONDS,
} from "./constants.js";
import type {
  DatadogConfig,
  GrafanaConfig,
  GrafanaMatcher,
  GrafanaMatchOperator,
  MetricQuery,
  ProviderFetch,
  ProviderRequestInit,
  SearchParamValue,
} from "./types.js";

export const datadogApiUrl = ({ site }: DatadogConfig, path: string) =>
  new URL(path, `https://api.${site}`);

export const datadogAppUrl = ({ site }: DatadogConfig, path: string) =>
  new URL(
    path,
    site.split(".").length === 2 ? `https://app.${site}` : `https://${site}`,
  );

export const grafanaUrl = ({ url }: GrafanaConfig, path: string) =>
  new URL(`${url.replace(/\/+$/, "")}${path}`);

export const withSearchParams = (
  url: URL,
  params: Record<string, SearchParamValue>,
) => {
  for (const [name, value] of Object.entries(params)) {
    for (const item of [value].flat()) {
      if (item !== undefined) {
        url.searchParams.append(name, String(item));
      }
    }
  }

  return url;
};

export const tagsToLabels = (tags: string[]) =>
  Object.fromEntries(
    tags.map((tag) => {
      const [name = tag, ...value] = tag.split(":");

      return [name, value.join(":")];
    }),
  );

export const metricStepSeconds = ({ from, to }: MetricQuery) =>
  Math.max(
    MIN_METRIC_STEP_SECONDS,
    Math.ceil((to.getTime() - from.getTime()) / 1000 / MAX_METRIC_POINTS),
  );

export const toEpochSeconds = (date: Date) => date.getTime() / 1000;

export const parseGrafanaMatchers = (scope: string): GrafanaMatcher[] => {
  if (
    scope
      .replace(GRAFANA_MATCHER, "")
      .replace(GRAFANA_MATCHER_SEPARATORS, "") !== ""
  ) {
    throw new RangeError(
      `A Grafana scope must be label matchers like service="checkout", not "${scope}"`,
    );
  }

  return [...scope.matchAll(GRAFANA_MATCHER)].map(
    ([, label = "", operator, quoted, bare = ""]) => [
      label,
      operator as GrafanaMatchOperator,
      quoted === undefined ? bare.trim() : quoted.replace(/\\(.)/g, "$1"),
    ],
  );
};

export const formatGrafanaMatcher = ([
  label,
  operator,
  value,
]: GrafanaMatcher) => `${label}${operator}${JSON.stringify(value)}`;

export class ProviderRequestError extends Error {
  public constructor(
    public readonly status: number,
    url: URL,
    body: string,
  ) {
    super(
      `${url.host} answered ${status} for ${url.pathname}: ${body.slice(0, MAX_ERROR_BODY_CHARS)}`,
    );

    this.name = "ProviderRequestError";
  }
}

export const requestJson = async <T>(
  fetch: ProviderFetch,
  url: URL,
  init: ProviderRequestInit = {},
): Promise<T> => {
  const response = await fetch(url, {
    ...init,
    headers: { accept: "application/json", ...init.headers },
  });

  const body = await response.text();

  if (!response.ok) {
    throw new ProviderRequestError(response.status, url, body);
  }

  return (body === "" ? undefined : JSON.parse(body)) as T;
};

export const postJson = <T>(fetch: ProviderFetch, url: URL, body: unknown) =>
  requestJson<T>(fetch, url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const unlessNotFound = (error: unknown) => {
  if (error instanceof ProviderRequestError && error.status === 404) {
    return undefined;
  }

  throw error;
};

export const deleteIfExists = async (
  fetch: ProviderFetch,
  url: URL,
  headers: Record<string, string> = {},
) => {
  await requestJson<unknown>(fetch, url, { method: "DELETE", headers }).catch(
    unlessNotFound,
  );
};
