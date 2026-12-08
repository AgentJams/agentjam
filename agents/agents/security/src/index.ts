import { manageLifecycle } from "@agentjam/lib-lifecycle";
import { ModelServices } from "@agentjam/lib-models";
import { oauthCallbackRoutes, ServerServices } from "@agentjam/lib-server";
import { create } from "@agentjam/sdk";
import { AGENT_NAME } from "./agent/constants.js";
import { AgentServices } from "./agent/services.js";
import { DEFAULT_MONGODB_URI } from "./database/constants.js";
import { database } from "./database/models.js";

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

  const server = ServerServices.serve(
    oauthCallbackRoutes(agent, [process.env.GITHUB_REDIRECT_URI!]),
    Number(process.env.PORT ?? 40003),
  );

  manageLifecycle(agent, {
    beforeClose: () => server.close(),
    afterClose: () => database.disconnect(),
  });
};

await init();
