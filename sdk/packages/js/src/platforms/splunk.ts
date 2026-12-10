import { constructSecretPreset } from "./presets.js";

/**
 * Connects a skill to a Splunk deployment with a user's authentication token, which the human enters in the
 * platform's form and tasks reach through `connectionFetch()`.
 *
 * @param options The requests the skill may send, and descriptions replacing the defaults of `baseUrl` and `token`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
 */
export const splunkConnection = constructSecretPreset("splunk", [
  "baseUrl",
  "token",
]);
