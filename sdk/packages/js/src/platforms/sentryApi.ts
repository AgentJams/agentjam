import { AgentJamError } from "../errors.js";
import type { JsonSchema } from "../types.js";

/** The Sentry region an organization's data lives in, which picks its API's host. */
export type SentryRegion = "us" | "de";

/** @internal The pattern of a Sentry organization's or project's slug. */
export const slugPattern = "^[a-z0-9][a-z0-9_-]*$";

/** @internal The config property naming the region a schedule's organization lives in. */
export const regionProperty: JsonSchema = {
  enum: ["us", "de"],
  description:
    "The Sentry region the organization's data lives in. Defaults to us",
};

/** @internal The config property naming a schedule's Sentry organization. */
export const organizationProperty: JsonSchema = {
  type: "string",
  pattern: slugPattern,
  description: "The Sentry organization's slug",
};

/**
 * @internal Asks Sentry's API in `region` for `path` with `token`.
 *
 * @throws {AgentJamError} If Sentry refuses the request.
 */
export const requestSentry = async <Body>(
  token: string,
  region: SentryRegion,
  path: string,
): Promise<Body> => {
  const response = await fetch(new URL(path, `https://${region}.sentry.io`), {
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    throw new AgentJamError(
      `Sentry answered ${response.status} for ${path}: ${await response.text()}`,
    );
  }

  return (await response.json()) as Body;
};
