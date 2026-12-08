import type { OAuthConnection, OAuthPresetOptions } from "../connections.js";
import { oauthConnection } from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { OAuthProfile } from "../providers.js";
import type { SecretPresetOptions } from "../secrets.js";
import { constructSecretConnection } from "../secrets.js";
import type { ConnectionScopes, SecretConnection } from "../types.js";

/** A platform whose connection preset `constructOAuthPreset()` builds. */
type OAuthPlatform = {
  provider: string;
  profile: OAuthProfile;
  /** The prefix of the platform's environment variables, such as `GITHUB` for `GITHUB_CLIENT_ID`. */
  prefix: string;
  /** The platform's name on the pages the human sees, such as "GitHub". */
  label: string;
  /** The platform's logo, as an inline `<svg>`. */
  icon: string;
};

const readClientSetting = (
  provider: string,
  option: string,
  variable: string,
  value = process.env[variable],
) => {
  if (!value) {
    throw new AgentJamError(
      `The ${provider} connection needs a ${option} option or the ${variable} environment variable`,
    );
  }

  return value;
};

/**
 * Builds a platform's OAuth connection, reading each client setting `options` leave out from the platform's
 * environment variables.
 *
 * @param platform The platform's provider, profile, environment variable prefix, name and logo.
 * @param options The preset's options, with the scopes to request.
 * @returns The connection.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const constructOAuthPreset = <Token extends string>(
  { provider, profile, prefix, ...platform }: OAuthPlatform,
  {
    clientId,
    clientSecret,
    redirectUri,
    label = platform.label,
    icon = platform.icon,
    ...options
  }: OAuthPresetOptions & { scopes: ConnectionScopes<Token> },
): OAuthConnection<Token> =>
  oauthConnection({
    ...options,
    provider,
    profile,
    label,
    icon,
    clientId: readClientSetting(
      provider,
      "clientId",
      `${prefix}_CLIENT_ID`,
      clientId,
    ),
    clientSecret: readClientSetting(
      provider,
      "clientSecret",
      `${prefix}_CLIENT_SECRET`,
      clientSecret,
    ),
    redirectUri: readClientSetting(
      provider,
      "redirectUri",
      `${prefix}_REDIRECT_URI`,
      redirectUri,
    ),
  });

/**
 * Builds a platform's secret connection preset, which takes the requests the skill may send along with descriptions
 * replacing the defaults of the fields the platform's credential has.
 *
 * @param provider The provider the credential is for, such as `datadog`.
 * @param fields The name of each field the credential has.
 * @returns The preset.
 */
export const constructSecretPreset =
  <Field extends string>(provider: string, fields: readonly Field[]) =>
  ({
    allow,
    descriptions,
  }: SecretPresetOptions<Field> = {}): SecretConnection =>
    constructSecretConnection({ provider, fields, descriptions, allow });
