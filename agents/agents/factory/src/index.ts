import { WorkspaceCommands } from "@agentjam/lib-harness";
import { manageLifecycle } from "@agentjam/lib-lifecycle";
import { ModelServices } from "@agentjam/lib-models";
import {
  oauthCallbackRoutes,
  ServerServices,
  webhookRoutes,
} from "@agentjam/lib-server";
import { create } from "@agentjam/sdk";
import { pagerdutyWebhooks } from "@agentjam/sdk/pagerduty";
import { AGENT_NAME } from "./agent/constants.js";
import { AgentServices } from "./agent/services.js";
import { AlertServices } from "./alerts/services.js";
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

  const webhookSecret = process.env.WEBHOOK_SECRET;

  const server = ServerServices.serve(
    [
      ...oauthCallbackRoutes(agent, [
        process.env.GITHUB_REDIRECT_URI!,
        process.env.ATLASSIAN_REDIRECT_URI!,
        process.env.SENTRY_REDIRECT_URI!,
        process.env.PAGERDUTY_REDIRECT_URI!,
      ]),
      ...(webhookSecret
        ? [
            ...webhookRoutes(process.env.PAGERDUTY_WEBHOOK_URL, (request) =>
              agent.receiveEvents(
                pagerdutyWebhooks({ secret: webhookSecret }),
                request,
              ),
            ),
            ...webhookRoutes(process.env.DATADOG_WEBHOOK_URL, (request) =>
              agent.receiveEvents(
                AlertServices.webhooks("datadog", webhookSecret),
                request,
              ),
            ),
            ...webhookRoutes(process.env.GRAFANA_WEBHOOK_URL, (request) =>
              agent.receiveEvents(
                AlertServices.webhooks("grafana", webhookSecret),
                request,
              ),
            ),
          ]
        : []),
    ],
    Number(process.env.PORT ?? 40001),
  );

  manageLifecycle(agent, {
    beforeClose: () => server.close(),
    afterClose: () => database.disconnect(),
  });

  if (WorkspaceCommands.isConfigured()) SandboxServices.keepSweeping();
};

await init();
