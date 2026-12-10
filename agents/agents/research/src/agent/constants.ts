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

export const MARKUP_BPS = 500;

export const DEEP_RESEARCH_MIN_AUTHORIZED_CENTS = 90;

export const MONITOR_MIN_AUTHORIZED_CENTS = 50;
