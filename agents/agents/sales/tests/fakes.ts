import type { BilledTask } from "@agentjam/lib-harness";
import { vi } from "vitest";
import { SearchServices } from "../src/search/services.js";
import type { SearchHit } from "../src/search/types.js";
import type { ApiRoutes, SearchResults } from "./types.js";

export const APOLLO_HOST = "api.apollo.io";
export const PROSPEO_HOST = "api.prospeo.io";
export const HUNTER_HOST = "api.hunter.io";
export const ZEROBOUNCE_HOST = "api.zerobounce.net";

export const stubApis = (routes: ApiRoutes) => {
  const realFetch = globalThis.fetch;

  const fetchMock = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);

    // WARNING: MemoryRelay serves a task's attachments from data: URLs through fetch, so those must reach the real one.
    if (url.protocol === "data:") return realFetch(input, init);

    const route = routes[url.host];

    if (!route) throw new Error(`Unexpected request to ${url.host}`);

    const body =
      typeof init.body === "string" ? JSON.parse(init.body) : undefined;

    const answer = route(url, body);

    return typeof answer === "number"
      ? new Response(null, { status: answer })
      : Response.json(answer);
  });

  vi.stubGlobal("fetch", fetchMock);

  return fetchMock;
};

export const requestedHosts = (fetchMock: ReturnType<typeof stubApis>) =>
  fetchMock.mock.calls.map(([input]) => new URL(input).host);

export const stubSearch = (results: SearchResults) =>
  vi
    .spyOn(SearchServices, "search")
    .mockImplementation(async (query, options) => results(query, options));

export const linkedinHit = (pageTitle: string, slug: string): SearchHit => ({
  title: `${pageTitle} | LinkedIn`,
  url: `https://www.linkedin.com/in/${slug}`,
  text: "",
});

export const zeroBounce =
  (statuses: Record<string, string> = {}) =>
  (url: URL) => ({
    status: statuses[url.searchParams.get("email") ?? ""] ?? "invalid",
  });

export const createBilledTask = () => {
  const increments: number[] = [];

  const task: BilledTask = {
    incrementCost: (costCents) => {
      increments.push(costCents);
    },
  };

  return { task, increments };
};
