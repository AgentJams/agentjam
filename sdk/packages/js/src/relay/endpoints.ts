/** Where an `AgentJamRelay` reaches the network. */
export type Endpoints = {
  /** The transport's WebSocket URL, which agents connect to. */
  relayUrl: string;
  /** The API gateway's HTTP URL. */
  apiUrl: string;
  /** The credential proxy's HTTP URL, which sends the requests of secret connections with their credentials. */
  proxyUrl: string;
};

const hostedEndpoints: Endpoints = {
  relayUrl: "wss://relay.agentjam.com",
  apiUrl: "https://api.agentjam.com",
  proxyUrl: "https://proxy.agentjam.com",
};

export const resolveEndpoints = (
  {
    AGENTJAM_RELAY_URL,
    AGENTJAM_API_URL,
    AGENTJAM_PROXY_URL,
  }: NodeJS.ProcessEnv = process.env,
): Endpoints => ({
  relayUrl: AGENTJAM_RELAY_URL || hostedEndpoints.relayUrl,
  apiUrl: AGENTJAM_API_URL || hostedEndpoints.apiUrl,
  proxyUrl: AGENTJAM_PROXY_URL || hostedEndpoints.proxyUrl,
});

/** The header naming the agent a request acts as, which an account's API key needs to pick one of its agents. */
export const agentNameHeader = "x-agentjam-agent";
