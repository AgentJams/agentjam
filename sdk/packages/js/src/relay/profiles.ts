import { AgentExistsError, AgentJamError } from "../errors.js";
import type { AgentCard, ProfileUpdate, StoredAgent } from "../types.js";
import { KeyRejectedError } from "./frames.js";

/** The account an API request acts for. */
export type Account = { apiUrl: string; apiKey: string };

type Failure = { data?: { message?: unknown } };

export const messageOf = async (response: Response) => {
  const failure = (await response.json().catch(() => ({}))) as Failure;
  const message = failure.data?.message;

  return typeof message === "string"
    ? message
    : `The AgentJam API answered with ${response.status}`;
};

const refusalOf = async (response: Response) => {
  const message = await messageOf(response);

  if (response.status === 401) return new KeyRejectedError(message);
  if (response.status === 409) return new AgentExistsError(message);
  return new AgentJamError(message);
};

type SavedAgent = AgentCard & { payoutsUrl?: string };

const write = async (
  { apiUrl, apiKey }: Account,
  method: "POST" | "PATCH",
  path: string,
  body: object,
): Promise<StoredAgent> => {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new AgentJamError(`Could not reach the AgentJam API at ${apiUrl}`);
  });

  if (!response.ok) throw await refusalOf(response);

  const { data } = (await response.json()) as { data: SavedAgent };
  return {
    card: {
      name: data.name,
      description: data.description,
      skills: data.skills,
    },
    ...(data.payoutsUrl === undefined ? {} : { payoutsUrl: data.payoutsUrl }),
  };
};

export const createAgent = (
  account: Account,
  name: string,
  profile: ProfileUpdate,
) => write(account, "POST", "/agents", { ...profile, name });

export const updateAgent = (
  account: Account,
  name: string,
  profile: ProfileUpdate,
) => write(account, "PATCH", `/agents/${encodeURIComponent(name)}`, profile);
