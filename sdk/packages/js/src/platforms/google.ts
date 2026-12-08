import type { OAuthConnection, OAuthPresetOptions } from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { Account, OAuthProfile, TokenResponse } from "../providers.js";
import {
  constructStandardProfile,
  defaultToken,
  readIdTokenClaims,
} from "../providers.js";
import { constructOAuthPreset } from "./presets.js";

type IdentityClaims = { sub: string; email?: string };

const userinfoUrl = "https://openidconnect.googleapis.com/v1/userinfo";

const googleIcon = `<svg viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>`;

/** The scopes every authorization asks for besides the skill's, so Google names the account in an ID token. */
const identityScopes = ["openid", "email"];

const standardProfile = constructStandardProfile({
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  params: {
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
  },
});

const constructAccount = ({ sub, email }: IdentityClaims): Account => ({
  id: sub,
  ...(email !== undefined && { name: email }),
});

const readIdentity = (body: TokenResponse) => {
  const claims = readIdTokenClaims(body) as IdentityClaims | undefined;

  return claims && constructAccount(claims);
};

/**
 * How to run Google's OAuth flow, which asks for offline access so a grant keeps working between tasks. Every
 * authorization also asks for `openid` and `email`, so the account is the human's Google id, named by their address.
 */
export const googleProfile: OAuthProfile = {
  ...standardProfile,
  constructAuthorizeParams: (scopes) => {
    const requested = new Set([
      ...(scopes[defaultToken] ?? []),
      ...identityScopes,
    ]);

    return {
      ...standardProfile.constructAuthorizeParams(scopes),
      scope: [...requested].join(" "),
    };
  },
  constructAccountParams: (loginHint) => ({
    prompt: "consent select_account",
    ...(loginHint !== undefined && { login_hint: loginHint }),
  }),
  fetchAccount: async ({ accessToken }, named) => {
    if (named) return named;

    const response = await fetch(userinfoUrl, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new AgentJamError(
        `Google refused to name the connected account (status ${response.status})`,
      );
    }

    return constructAccount((await response.json()) as IdentityClaims);
  },
  parseTokens: (body, previous) => {
    const account = readIdentity(body);

    return {
      ...standardProfile.parseTokens(body, previous),
      ...(account && { account }),
    };
  },
};

/**
 * Connects a skill to a human's Google account. The client settings left out are read from `GOOGLE_CLIENT_ID`,
 * `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI`.
 *
 * @param options The scopes to request, such as `https://www.googleapis.com/auth/gmail.readonly`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const googleConnection = (
  options: OAuthPresetOptions & { scopes: string[] },
): OAuthConnection<"default"> =>
  constructOAuthPreset(
    {
      provider: "google",
      profile: googleProfile,
      prefix: "GOOGLE",
      label: "Google",
      icon: googleIcon,
    },
    options,
  );
