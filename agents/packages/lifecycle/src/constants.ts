// INVARIANT: stays a few seconds under the 30 second grace period the host gives between SIGTERM and SIGKILL,
// leaving time to stop the agent's pollers and servers and close() before it's killed.
export const SHUTDOWN_DRAIN_MS = 25_000;

// INVARIANT: matches the port the stack's healthcheck polls in docker-compose.yml.
export const DEFAULT_HEALTH_PORT = 9000;

export const HEALTH_PATH = "/health";
