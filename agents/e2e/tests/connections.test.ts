import {
  create,
  MemoryRelay,
  type Agent,
  type AgentProfile,
  type ConnectHandlers,
} from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_NAME as CODER_NAME } from "../../agents/coder/src/agent/constants.js";
import { AgentServices as CoderServices } from "../../agents/coder/src/agent/services.js";
import { AGENT_NAME as FACTORY_NAME } from "../../agents/factory/src/agent/constants.js";
import { AgentServices as FactoryServices } from "../../agents/factory/src/agent/services.js";
import { AGENT_NAME as MAIL_NAME } from "../../agents/mail/src/agent/constants.js";
import { AgentServices as MailServices } from "../../agents/mail/src/agent/services.js";
import { AGENT_NAME as SECURITY_NAME } from "../../agents/security/src/agent/constants.js";
import { AgentServices as SecurityServices } from "../../agents/security/src/agent/services.js";
import { addressOf } from "./fakes.js";

let agents: Agent[] = [];

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
  agents = [];
});

describe("OAuth connections", () => {
  it("serve one agent each, so the agents with OAuth connections connect side by side in one process", async () => {
    const network = new MemoryRelay();
    const model = new MockLanguageModelV4();

    const connectAgent = async <Context extends object>(
      name: string,
      profile: AgentProfile,
      handlers: ConnectHandlers<Context>,
    ) => (await create({ name, network, ...profile })).connect(handlers);

    agents = await Promise.all([
      connectAgent(
        addressOf(CODER_NAME),
        CoderServices.profile(),
        CoderServices.connection(),
      ),
      connectAgent(
        addressOf(FACTORY_NAME),
        FactoryServices.profile(),
        FactoryServices.connection(() => model),
      ),
      connectAgent(
        addressOf(MAIL_NAME),
        MailServices.profile(),
        MailServices.connection(model),
      ),
      connectAgent(
        addressOf(SECURITY_NAME),
        SecurityServices.profile(),
        SecurityServices.connection(() => model),
      ),
    ]);

    expect(agents.map((agent) => agent.name)).toEqual(
      [CODER_NAME, FACTORY_NAME, MAIL_NAME, SECURITY_NAME].map(addressOf),
    );
  });
});
