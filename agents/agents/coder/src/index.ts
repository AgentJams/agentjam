import { manageLifecycle } from "@agentjam/lib-lifecycle";
import { create } from "@agentjam/sdk";
import { AGENT_NAME } from "./agent/constants.js";
import { AgentServices } from "./agent/services.js";
import { serveGitHubPages } from "./auth/services.js";
import { githubOAuth } from "./connections/constants.js";
import { SecretServices } from "./credentials/services.js";
import { DEFAULT_MONGODB_URI } from "./database/constants.js";
import { database } from "./database/models.js";
import { SandboxServices } from "./sandbox/services.js";
import { requireBuiltTemplate } from "./sandbox/template.js";
import { SNAPSHOT_SWEEP_INTERVAL_MS } from "./snapshots/constants.js";
import { RepoSnapshotServices } from "./snapshots/services.js";
import { WebhookServices } from "./webhooks/services.js";

const init = async () => {
  await requireBuiltTemplate();
  await database.connect(process.env.MONGODB_URI || DEFAULT_MONGODB_URI);

  const stopWatchingGitHub = githubOAuth.watch((event) => {
    if (event.type === "revoked") {
      RepoSnapshotServices.deleteForPrincipal(event.principal).catch(
        console.error,
      );

      SecretServices.removeForPrincipal(event.principal).catch(console.error);
    }
  });

  const snapshotSweep = setInterval(() => {
    RepoSnapshotServices.sweepIdle().catch(console.error);
  }, SNAPSHOT_SWEEP_INTERVAL_MS);

  SandboxServices.keepSweeping();

  const agentHandle = await create({
    upsert: true,
    name: AGENT_NAME,
    ...AgentServices.profile(),
  });

  const agent = await agentHandle.connect(AgentServices.connection());
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;

  const server = serveGitHubPages(
    agent,
    process.env.GITHUB_APP_REDIRECT_URI!,
    Number(process.env.PORT ?? 40000),
    webhookSecret
      ? (request) =>
          agent.receiveEvents(WebhookServices.source(webhookSecret), request)
      : undefined,
    (request, response, url) =>
      SecretServices.servePage(request, response, url),
  );

  manageLifecycle(agent, {
    beforeClose: () => {
      clearInterval(snapshotSweep);
      stopWatchingGitHub();
      server.close();
    },
    afterClose: () => database.disconnect(),
  });
};

await init();
