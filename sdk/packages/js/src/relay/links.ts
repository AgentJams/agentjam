import { AgentJamError, describeError } from "../errors.js";
import type { FileRef, TextRef } from "../protocol.js";
import { agentNameHeader } from "./endpoints.js";
import type { Account } from "./profiles.js";
import { messageOf } from "./profiles.js";

/**
 * Asks the AgentJam API for a fresh link to a task's attachment or file artifact, such as once the old one expires.
 *
 * @param account The API and key to request the link from.
 * @param agent The name of the agent reading the file, a party to its task.
 * @param file The file and the task it belongs to.
 * @returns The fresh signed link.
 * @throws {AgentJamError} If the API can't be reached or refuses the link.
 */
export const requestFileLink = async (
  { apiUrl, apiKey }: Account,
  agent: string,
  { requester, taskId, kind, id }: FileRef,
) => {
  const path = [requester, taskId, `${kind}s`, id]
    .map(encodeURIComponent)
    .join("/");

  const failure = (reason: string) =>
    new AgentJamError(`Couldn't renew the link to ${kind} ${id}: ${reason}`);

  const response = await fetch(`${apiUrl}/files/tasks/${path}`, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      [agentNameHeader]: encodeURIComponent(agent),
    },
  }).catch((error: unknown) => {
    throw failure(describeError(error));
  });

  if (!response.ok) throw failure(await messageOf(response));

  const { data } = (await response.json()) as { data: { url: string } };

  return data.url;
};

/**
 * Asks the AgentJam API for a finished text artifact of a task whole, such as one a recap cut short.
 *
 * @param account The API and key to request the text from.
 * @param agent The name of the agent reading the text, a party to its task.
 * @param text The text artifact and the task it belongs to.
 * @returns The whole text.
 * @throws {AgentJamError} If the API can't be reached or refuses the text.
 */
export const requestArtifactText = async (
  { apiUrl, apiKey }: Account,
  agent: string,
  { requester, taskId, artifactId }: TextRef,
) => {
  const path = [requester, taskId, "artifacts", artifactId, "text"]
    .map(encodeURIComponent)
    .join("/");

  const failure = (reason: string) =>
    new AgentJamError(`Couldn't read text artifact ${artifactId}: ${reason}`);

  const response = await fetch(`${apiUrl}/files/tasks/${path}`, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      [agentNameHeader]: encodeURIComponent(agent),
    },
  }).catch((error: unknown) => {
    throw failure(describeError(error));
  });

  if (!response.ok) throw failure(await messageOf(response));

  return response.text();
};
