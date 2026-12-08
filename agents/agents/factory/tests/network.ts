import type { SupportedModel } from "@agentjam/lib-models";
import { MemoryOAuthRelay } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  type Agent,
  type MemoryRelayOptions,
} from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { AGENT_ADDRESS } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { CODER_AGENT_NAME } from "../src/coder/constants.js";
import { createAccount, createFakeCoder, createMockModel } from "./fakes.js";

// INVARIANT: MemoryRelay gives an agent without a human the principal `guest:<name>`.
const REQUESTER_NAME = "alice";

export interface FactoryNetwork {
  requester: Agent;
  coder: ReturnType<typeof createFakeCoder>;
  /** The model each of the factory's tasks chose, in the order its skills built them. */
  chosenModels: SupportedModel[];
  close(): Promise<void>;
}

/**
 * Connects a requester, the factory agent and a fake coder agent on one in-memory relay.
 *
 * Precondition: the test mocked the OAuth connections in `src/connections/constants.js`, which the
 * profile declares.
 *
 * @param model The model the factory's tasks use, whichever model their input chose.
 * @param secrets A stub for each secret connection a task's skills connect, such as a log provider's.
 * @return The requester, the fake coder agent, the models the tasks chose, and how to close every agent.
 */
export const connectFactoryNetwork = async (
  model: LanguageModel = createMockModel(),
  secrets: NonNullable<MemoryRelayOptions["secrets"]> = {},
): Promise<FactoryNetwork> => {
  const network = new MemoryRelay({ secrets });
  const coder = createFakeCoder(createAccount("github"));
  const chosenModels: SupportedModel[] = [];

  const factoryHandle = await create({
    name: AGENT_ADDRESS,
    network,
    ...AgentServices.profile(),
  });

  const coderHandle = await create({
    name: CODER_AGENT_NAME,
    network,
    skills: coder.skills,
  });

  const requester = await (
    await create({ name: REQUESTER_NAME, network })
  ).connect();

  const agents = [
    requester,
    await factoryHandle.connect(
      AgentServices.connection((choice) => {
        chosenModels.push(choice);

        return model;
      }),
    ),
    await coderHandle.connect({ onTask: coder.onTask }),
  ];

  return {
    requester,
    coder,
    chosenModels,
    close: async () => {
      await Promise.all(agents.map((agent) => agent.close()));
    },
  };
};

export const connectFactory = async () => {
  const handle = await create({
    name: AGENT_ADDRESS,
    network: new MemoryOAuthRelay(),
    ...AgentServices.profile(),
  });

  return handle.connect(AgentServices.connection(() => createMockModel()));
};
