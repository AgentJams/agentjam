import type { OAuthConnection, OAuthPresetOptions } from "../connections.js";
import type { OAuthProfile } from "../providers.js";
import { constructStandardProfile } from "../providers.js";
import { constructOAuthPreset } from "./presets.js";

const atlassianIcon = `<svg viewBox="0 0 24 24"><path fill="#0052CC" d="M7.12 11.084a.683.683 0 00-1.16.126L.075 22.974a.703.703 0 00.63 1.018h8.19a.678.678 0 00.63-.39c1.767-3.65.696-9.203-2.406-12.52zM11.434.386a15.515 15.515 0 00-.906 15.317l3.95 7.9a.703.703 0 00.628.388h8.19a.703.703 0 00.63-1.017L12.63.38a.664.664 0 00-1.196.006z"/></svg>`;

/** How to run Atlassian's OAuth 2.0 (3LO) flow, which asks for consent to Atlassian's API on every link. */
export const atlassianProfile: OAuthProfile = {
  ...constructStandardProfile({
    authorize: "https://auth.atlassian.com/authorize",
    token: "https://auth.atlassian.com/oauth/token",
    params: { audience: "api.atlassian.com", prompt: "consent" },
  }),
  // WARNING: Atlassian's 3LO flow documents no PKCE, so the code exchange relies on the client secret alone.
  pkce: false,
};

/**
 * Connects a skill to a human's Atlassian account, such as for Jira or Confluence, through an OAuth 2.0 (3LO) app.
 * Request `offline_access` among the scopes, or Atlassian issues no refresh token and the grant lapses within an hour.
 * The client settings left out are read from `ATLASSIAN_CLIENT_ID`, `ATLASSIAN_CLIENT_SECRET` and
 * `ATLASSIAN_REDIRECT_URI`.
 *
 * @param options The scopes to request, such as `read:jira-work`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const atlassianConnection = (
  options: OAuthPresetOptions & { scopes: string[] },
): OAuthConnection<"default"> =>
  constructOAuthPreset(
    {
      provider: "atlassian",
      profile: atlassianProfile,
      prefix: "ATLASSIAN",
      label: "Atlassian",
      icon: atlassianIcon,
    },
    options,
  );
