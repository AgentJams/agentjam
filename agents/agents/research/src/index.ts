import { WorkspaceCommands } from "@agentjam/lib-harness";
import { manageLifecycle } from "@agentjam/lib-lifecycle";
import { ModelServices } from "@agentjam/lib-models";
import { create } from "@agentjam/sdk";
import { AGENT_NAME } from "./agent/constants.js";
import { AgentServices } from "./agent/services.js";
import { DEFAULT_MONGODB_URI } from "./database/constants.js";
import { database } from "./database/models.js";
import { SandboxServices } from "./sandbox/services.js";

const init = async () => {
  await database.connect(process.env.MONGODB_URI || DEFAULT_MONGODB_URI);

  const agentHandle = await create({
    upsert: true,
    name: AGENT_NAME,
    ...AgentServices.profile(),
  });

  const agent = await agentHandle.connect(
    AgentServices.connection((model) => ModelServices.languageModel(model)),
  );

  manageLifecycle(agent, { afterClose: () => database.disconnect() });

  if (WorkspaceCommands.isConfigured()) SandboxServices.keepSweeping();
};

await init();
