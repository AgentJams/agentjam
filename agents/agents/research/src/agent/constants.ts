import {
  constructMeteredPrice,
  constructModelRates,
  constructSandboxRate,
} from "@agentjam/lib-costs";
import { DEFAULT_MODEL } from "@agentjam/lib-models";
import {
  SANDBOX_MEMORY_MIB,
  SANDBOX_VCPUS,
  SEARCH_CENTS,
} from "../sandbox/constants.js";

const AGENTJAM_DEV_MCP_URL = "http://localhost:7072/mcp";
const AGENTJAM_PROD_MCP_URL = "https://mcp.agentjam.com/mcp";

export const AGENTJAM_MCP_URL =
  process.env.NODE_ENV === "prod"
    ? AGENTJAM_PROD_MCP_URL
    : AGENTJAM_DEV_MCP_URL;

export const AGENT_NAME = "research";

export const DEEP_RESEARCH_SKILL_NAME = "Deep Research";

export const DIGEST_SKILL_NAME = "Research Digest";

export const MONITOR_SKILL_NAME = "Monitor Webpages";

export const DEEP_RESEARCH_HOLD_CENTS = 90;

export const MONITOR_HOLD_CENTS = 50;

const SKILL_RATES = [
  ...constructModelRates(DEFAULT_MODEL),
  constructSandboxRate(SANDBOX_VCPUS, SANDBOX_MEMORY_MIB / 1024),
  { item: "Exa search", unit: "search", cents: SEARCH_CENTS },
];

const SKILL_PRICE_NOTE =
  "Raw model, sandbox and search cost, with no markup. The rates are the default model's, and other " +
  "models bill at their own token prices.";

export const DEEP_RESEARCH_PRICE = constructMeteredPrice({
  holdCents: DEEP_RESEARCH_HOLD_CENTS,
  rates: SKILL_RATES,
  typicalCents: { low: 100, high: 400 },
  note: SKILL_PRICE_NOTE,
});

export const DIGEST_PRICE = constructMeteredPrice({
  holdCents: DEEP_RESEARCH_HOLD_CENTS,
  rates: SKILL_RATES,
  typicalCents: { low: 50, high: 200 },
  note: SKILL_PRICE_NOTE,
});

export const MONITOR_PRICE = constructMeteredPrice({
  holdCents: MONITOR_HOLD_CENTS,
  rates: SKILL_RATES,
  typicalCents: { low: 1, high: 20 },
  note: SKILL_PRICE_NOTE,
});
