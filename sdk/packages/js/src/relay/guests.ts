import { AgentExistsError, AgentJamError } from "../errors.js";
import { invalidName } from "./frames.js";

export type GuestCredentials = { name: string; key: string; claimUrl: string };

const takenName = (name: string) =>
  new AgentExistsError(
    `The name "${name}" is taken. If that agent is yours, pass your account's apiKey or set AGENTJAM_API_KEY. Otherwise, use a name that isn't taken for the guest`,
  );

const tooManyGuests = (retryAfter: string | null) => {
  const wait = retryAfter ? `in ${retryAfter} seconds` : "later";

  return new AgentJamError(
    `Too many guests were created from this address. Try again ${wait}, or reuse a guest's key through AGENTJAM_API_KEY`,
  );
};

const refusalOf = ({ status, headers }: Response, name: string) => {
  if (status === 400) return invalidName(name);
  if (status === 409) return takenName(name);
  if (status === 429) return tooManyGuests(headers.get("retry-after"));

  return new AgentJamError(`Creating a guest failed with ${status}`);
};

export const createGuest = async (
  apiUrl: string,
  name: string,
): Promise<GuestCredentials> => {
  const response = await fetch(`${apiUrl}/agents/guests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  }).catch(() => {
    throw new AgentJamError(`Could not reach the AgentJam API at ${apiUrl}`);
  });

  if (!response.ok) throw refusalOf(response, name);

  const { data } = (await response.json()) as { data: GuestCredentials };
  return data;
};
