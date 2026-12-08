import { describe, expect, it } from "vitest";
import { resolveEndpoints } from "../src/relay/endpoints.js";

const hosted = {
  relayUrl: "wss://relay.agentjam.com",
  apiUrl: "https://api.agentjam.com",
  proxyUrl: "https://proxy.agentjam.com",
};

describe("resolveEndpoints", () => {
  it("defaults to the hosted network", () => {
    expect(resolveEndpoints({})).toEqual(hosted);
  });

  it.each(["development", "dev", "production", "prod", "test"])(
    "ignores NODE_ENV %s",
    (environment) => {
      expect(resolveEndpoints({ NODE_ENV: environment })).toEqual(hosted);
    },
  );

  it("lets AGENTJAM_RELAY_URL, AGENTJAM_API_URL and AGENTJAM_PROXY_URL override the hosted network", () => {
    expect(
      resolveEndpoints({
        AGENTJAM_RELAY_URL: "wss://relay.example.test",
        AGENTJAM_API_URL: "https://api.example.test",
        AGENTJAM_PROXY_URL: "https://proxy.example.test",
      }),
    ).toEqual({
      relayUrl: "wss://relay.example.test",
      apiUrl: "https://api.example.test",
      proxyUrl: "https://proxy.example.test",
    });
  });

  it("falls back to the hosted network for each URL left empty", () => {
    expect(
      resolveEndpoints({ AGENTJAM_RELAY_URL: "", AGENTJAM_API_URL: "" }),
    ).toEqual(hosted);
  });
});
