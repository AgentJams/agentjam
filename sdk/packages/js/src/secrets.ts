import type { ConnectionHolder, CredentialSource } from "./connections.js";
import { AgentJamError } from "./errors.js";
import type { CredentialChannel } from "./relay/relay.js";
import type {
  AllowedRequest,
  ConnectionFetch,
  CustomConnectionSpec,
  HttpMethod,
  SecretAuth,
  SecretConnection,
} from "./types.js";

/** The fields each auth type of a custom secret connection asks the human for. */
const authFields = {
  bearer: ["baseUrl", "apiKey"],
  header: ["baseUrl", "apiKey"],
} as const satisfies Record<SecretAuth["type"], readonly string[]>;

/** A field the auth type `Auth` asks the human for, such as `apiKey`. */
export type SecretAuthField<Auth extends SecretAuth = SecretAuth> =
  (typeof authFields)[Auth["type"]][number];

/** Options for `secretConnection()`. */
export type SecretConnectionOptions<Auth extends SecretAuth = SecretAuth> =
  Omit<CustomConnectionSpec, "auth"> & {
    /** The provider the credential is for, as 1 to 64 lowercase letters, digits, hyphens or underscores. */
    provider: string;
    /** How requests carry the API key. Defaults to `{ type: "bearer" }`. */
    auth?: Auth;
    /** What the human should enter for each field named, replacing its default description. */
    descriptions?: Partial<Record<SecretAuthField<Auth>, string>>;
    /** The only requests the skill may send with the credential. Defaults to any request under the base URL. */
    allow?: AllowedRequest[];
  };

/** Options for a platform's secret connection preset, such as `datadogConnection()`. */
export type SecretPresetOptions<Field extends string = string> = {
  /** The only requests the skill may send with the credential. Defaults to any request under the base URL. */
  allow?: AllowedRequest[];
  /** What the human should enter for each field named, replacing the preset's default description. */
  descriptions?: Partial<Record<Field, string>>;
};

/** @internal A secret connection bound to the relay connection that reaches its credential. */
export type SecretSource = CredentialSource & {
  readonly kind: "secret";
  fetch(
    holder: ConnectionHolder,
    ...request: Parameters<ConnectionFetch>
  ): Promise<Response>;
  config(holder: ConnectionHolder): Promise<Record<string, string>>;
};

type DescribedConnection = {
  provider: string;
  fields: readonly string[];
  descriptions?: Partial<Record<string, string>> | undefined;
  allow?: AllowedRequest[] | undefined;
};

const providerPattern = /^[a-z0-9_-]{1,64}$/;

const presetProviders = ["datadog", "grafana", "splunk", "posthog"];

const maxTitleLength = 100;

const headerNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/;

const httpMethods: readonly HttpMethod[] = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
];

const allowedPathPattern = /^\/[\w\-.~%!$&'()*+,;=:@/]*$/;

const dotSegmentPattern = /(^|\/)\.\.?(\/|$)/;

const isPath = (path: string) =>
  allowedPathPattern.test(path) && !dotSegmentPattern.test(path);

const findRequestProblem = ({ method, path }: AllowedRequest) => {
  if (!httpMethods.includes(method)) {
    return `A secret connection allows only ${httpMethods.join(", ")} requests, not ${method}`;
  }

  if (!isPath(path)) {
    return `The allowed path "${path}" must start with / and hold no query, fragment, or . or .. segment`;
  }

  return undefined;
};

const findBaseUrlProblem = (baseUrl: string) => {
  const url = URL.parse(baseUrl);
  if (!url) return `The base URL "${baseUrl}" isn't a URL`;

  if (url.protocol !== "https:") {
    return `The base URL ${baseUrl} must use HTTPS`;
  }

  if (url.username || url.password || url.search || url.hash) {
    return `The base URL ${baseUrl} can't carry credentials, a query or a fragment`;
  }

  return undefined;
};

const findConnectionProblem = ({
  provider,
  fields,
  descriptions = {},
  allow = [],
}: DescribedConnection) => {
  if (!providerPattern.test(provider)) {
    return `"${provider}" isn't a provider, which is 1 to 64 lowercase letters, digits, hyphens or underscores`;
  }

  const unknown = Object.keys(descriptions).find(
    (name) => !fields.includes(name),
  );
  if (unknown !== undefined) {
    return `The ${provider} connection has no "${unknown}" field to describe`;
  }

  return allow.map(findRequestProblem).find(Boolean);
};

const findSpecProblem = ({
  provider,
  title,
  auth,
  baseUrl,
  probe,
}: SecretConnectionOptions) => {
  if (presetProviders.includes(provider)) {
    return `Connect to ${provider} with ${provider}Connection(), which knows its credential`;
  }

  if (
    title !== undefined &&
    (title.length === 0 || title.length > maxTitleLength)
  ) {
    return `The ${provider} connection's title must be 1 to ${maxTitleLength} characters`;
  }

  if (auth && !Object.hasOwn(authFields, auth.type)) {
    return `A secret connection's auth type is bearer or header, not ${auth.type}`;
  }

  if (auth?.type === "header" && !headerNamePattern.test(auth.name)) {
    return `"${auth.name}" isn't a header name`;
  }

  if (baseUrl !== undefined) {
    const problem = findBaseUrlProblem(baseUrl);
    if (problem) return problem;
  }

  if (probe !== undefined && !isPath(probe)) {
    return `The probe path "${probe}" must start with / and hold no query, fragment, or . or .. segment`;
  }

  return undefined;
};

/** @internal Builds a secret connection to `provider` that asks for `fields`, without a spec. */
export const constructSecretConnection = (
  connection: DescribedConnection,
): SecretConnection => {
  const problem = findConnectionProblem(connection);
  if (problem) throw new AgentJamError(problem);

  const { provider, descriptions, allow } = connection;

  return {
    kind: "secret",
    provider,
    ...(descriptions && {
      descriptions: { ...descriptions } as Record<string, string>,
    }),
    ...(allow && {
      allow: allow.map(({ method, path }) => ({ method, path })),
    }),
  };
};

const constructAuth = (auth: SecretAuth): SecretAuth => {
  switch (auth.type) {
    case "bearer":
      return { type: "bearer" };

    case "header":
      return { type: "header", name: auth.name };

    default: {
      const unknown: never = auth;
      throw new AgentJamError(
        `A secret connection's auth type is bearer or header, not ${JSON.stringify(unknown)}`,
      );
    }
  }
};

/**
 * Connects a skill to an API key for a provider with no preset, such as Statuspage. The requester's human enters the
 * base URL and key once in a form the platform hosts, and tasks send requests through `connectionFetch()`, which the
 * platform forwards with the key added, so the agent never sees it.
 *
 * @param options The provider, how its requests carry the key, the form's defaults, and the requests the skill may send.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If `provider` isn't a provider name or has a preset, a header name, base URL, probe path or allowed request is invalid, or `descriptions` names a field the auth type doesn't ask for.
 */
export const secretConnection = <Auth extends SecretAuth = SecretAuth>(
  options: SecretConnectionOptions<Auth>,
): SecretConnection => {
  const problem = findSpecProblem(options);
  if (problem) throw new AgentJamError(problem);

  const { provider, title, auth, baseUrl, probe, descriptions, allow } =
    options;

  const connection = constructSecretConnection({
    provider,
    fields: authFields[auth?.type ?? "bearer"],
    descriptions,
    allow,
  });

  return {
    ...connection,
    spec: {
      ...(title !== undefined && { title }),
      ...(auth && { auth: constructAuth(auth) }),
      ...(baseUrl !== undefined && { baseUrl }),
      ...(probe !== undefined && { probe }),
    },
  };
};

/** @internal */
export const isSecretConnection = (
  connection: object,
): connection is SecretConnection =>
  "kind" in connection && connection.kind === "secret";

/** @internal */
export const isSecretSource = (
  source: CredentialSource,
): source is SecretSource => "kind" in source && source.kind === "secret";

/** @internal Binds a secret connection to the channel of the relay connection, which `channel` returns once connected. */
export const constructSecretSource = (
  { provider }: SecretConnection,
  channel: () => CredentialChannel,
): SecretSource => {
  const grantOf = ({ requester, id }: ConnectionHolder) => ({
    requester,
    id,
    provider,
  });

  return {
    kind: "secret",
    provider,
    scopes: [],
    revokeOnEnd: true,
    authorize: async (grant) => channel().authorize(grantOf(grant)),
    token: async () => {
      throw new AgentJamError(
        `The ${provider} connection is a secret connection, whose credential the agent never sees, so send its requests with connectionFetch()`,
      );
    },
    release: async (holder) => channel().release(grantOf(holder)),
    handOver: async () => {},
    watch: () => () => {},
    fetch: async (holder, input, init) =>
      channel().fetch(grantOf(holder), input, init),
    config: async (holder) => channel().config(grantOf(holder)),
  };
};
