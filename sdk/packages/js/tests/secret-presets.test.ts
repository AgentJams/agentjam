import { describe, expect, it } from "vitest";
import { AgentJamError } from "../src/index.js";
import { datadogConnection } from "../src/platforms/datadog.js";
import { grafanaConnection } from "../src/platforms/grafana.js";
import { posthogConnection } from "../src/platforms/posthog.js";
import { splunkConnection } from "../src/platforms/splunk.js";

describe("secret connection presets", () => {
  it.each([
    { provider: "datadog", connection: datadogConnection() },
    { provider: "grafana", connection: grafanaConnection() },
    { provider: "splunk", connection: splunkConnection() },
    { provider: "posthog", connection: posthogConnection() },
  ])(
    "declares the $provider provider alone, leaving its fields to the credential's defaults",
    ({ provider, connection }) => {
      expect(connection).toEqual({ kind: "secret", provider });
    },
  );

  it("sends the descriptions it names, with no spec", () => {
    const connection = datadogConnection({
      descriptions: { apiKey: "An API key that reads monitors" },
    });

    expect(connection).toEqual({
      kind: "secret",
      provider: "datadog",
      descriptions: { apiKey: "An API key that reads monitors" },
    });
  });

  it("passes the allowed requests through, checking them like secretConnection()", () => {
    const allow = [{ method: "GET" as const, path: "/api/v1/monitor/*" }];

    expect(grafanaConnection({ allow }).allow).toEqual(allow);
    expect(() =>
      grafanaConnection({ allow: [{ method: "GET", path: "api" }] }),
    ).toThrow(AgentJamError);
  });

  it("only takes descriptions of the preset's fields", () => {
    expect(() =>
      // @ts-expect-error datadogConnection() asks for no token field
      datadogConnection({ descriptions: { token: "A token" } }),
    ).toThrow('The datadog connection has no "token" field to describe');
  });
});
