import { constructSecretPreset } from "./presets.js";

/**
 * Connects a skill to a PostHog organization with a personal API key, which the human enters in the platform's form
 * and tasks reach through `connectionFetch()`.
 *
 * @param options The requests the skill may send, and descriptions replacing the defaults of `baseUrl` and `apiKey`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
 */
export const posthogConnection = constructSecretPreset("posthog", [
  "baseUrl",
  "apiKey",
]);
