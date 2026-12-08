import { createServer } from "node:http";
import {
  DEFAULT_HEALTH_PORT,
  HEALTH_PATH,
  SHUTDOWN_DRAIN_MS,
} from "./constants.js";
import type { DrainableAgent, ShutdownSteps } from "./types.js";

/**
 * Runs the agent until it's stopped: serves its health on `HEALTH_PORT`, and shuts it down gracefully on the first
 * SIGTERM or SIGINT, draining its session so the relay sends it no new work and its running tasks get
 * `SHUTDOWN_DRAIN_MS` to finish, then closing it and exiting.
 *
 * Precondition: called once the agent finished starting, after `connect()` and once its servers and pollers run,
 * since answering 200 is what tells the host the agent is ready.
 *
 * Postcondition: `GET /health` answers 200 until a signal starts the shutdown and 503 after it, and a second signal
 * exits at once, skipping the drain.
 *
 * @param agent The connected agent.
 * @param steps What to stop once the session drained, such as servers and pollers, before `close()`, and what to
 * release after it, such as the database connection.
 * @return The health server, listening on `HEALTH_PORT`, or `DEFAULT_HEALTH_PORT` when it's unset.
 */
export const manageLifecycle = (
  agent: DrainableAgent,
  { beforeClose, afterClose }: ShutdownSteps = {},
) => {
  let draining = false;

  const health = createServer((request, response) => {
    if (request.url !== HEALTH_PATH) {
      response.writeHead(404).end();

      return;
    }

    response.writeHead(draining ? 503 : 200).end();
  })
    // WARNING: logs rather than throws, so a second agent run on the same machine, finding the port taken, still runs.
    .on("error", console.error)
    .listen(Number(process.env.HEALTH_PORT ?? DEFAULT_HEALTH_PORT));

  const shutdown = async () => {
    draining = true;

    await agent.drain({ deadlineMs: SHUTDOWN_DRAIN_MS }).catch(console.error);
    await beforeClose?.();
    await agent.close();
    await afterClose?.();
    health.close();
    process.exit(0);
  };

  const onSignal = () => {
    // WARNING: removing both handlers lets a second signal kill the process at once, skipping the drain.
    process.off("SIGTERM", onSignal).off("SIGINT", onSignal);

    shutdown().catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });
  };

  process.once("SIGTERM", onSignal).once("SIGINT", onSignal);

  return health;
};
