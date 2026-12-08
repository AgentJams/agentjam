import { manageLifecycle } from "@agentjam/lib-lifecycle";
import { ModelServices } from "@agentjam/lib-models";
import { oauthCallbackRoutes, ServerServices } from "@agentjam/lib-server";
import { create } from "@agentjam/sdk";
import {
  AGENT_NAME,
  DEFAULT_AUTO_DRAFT_MODEL,
  DEFAULT_MAIL_MODEL,
} from "./agent/constants.js";
import { AgentServices } from "./agent/services.js";
import { readModelSetting } from "./agent/utils.js";
import { AutoDraftCoordinator } from "./autoDraft/coordinator.js";
import { database } from "./database/models.js";

const init = async () => {
  const mailModel = readModelSetting("MAIL_MODEL", DEFAULT_MAIL_MODEL);

  const autoDraftModel = readModelSetting(
    "AUTO_DRAFT_MODEL",
    DEFAULT_AUTO_DRAFT_MODEL,
  );

  await database.connect(process.env.MONGODB_URI!);

  const agentHandle = await create({
    upsert: true,
    name: AGENT_NAME,
    ...AgentServices.profile(),
  });

  const agent = await agentHandle.connect(
    AgentServices.connection(ModelServices.languageModel(mailModel)),
  );

  const server = ServerServices.serve(
    oauthCallbackRoutes(agent, [
      process.env.GOOGLE_REDIRECT_URI!,
      process.env.MICROSOFT_REDIRECT_URI!,
    ]),
    Number(process.env.PORT ?? 40002),
  );

  AutoDraftCoordinator.start(
    (event) => agent.dispatch(event),
    ModelServices.languageModel(autoDraftModel),
  );

  manageLifecycle(agent, {
    beforeClose: async () => {
      await AutoDraftCoordinator.shutdown();
      server.close();
    },
    afterClose: () => database.disconnect(),
  });
};

await init();
