import { SandboxUnreachableError, Secret, type SandboxNetworkOpts } from "e2b";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { SandboxSecret } from "../credentials/types.js";
import { gitAuthHeader } from "../github/utils.js";
import { MODEL_PROVIDERS } from "../pi/constants.js";
import type { ModelProvider } from "../pi/types.js";
import {
  ASIDE_DIRECTORY,
  ISOLATED_GIT,
  KEPT_DIRECTORY,
  LOST_SANDBOX_MESSAGE,
  PI_CGROUP_LAUNCHER,
  PROVIDER_CREDENTIALS,
} from "./constants.js";
import type { BootOptions } from "./types.js";

export const requesterFacing = (error: unknown) =>
  error instanceof SandboxUnreachableError
    ? new Error(LOST_SANDBOX_MESSAGE, { cause: error })
    : error;

export const shellQuote = (value: string) =>
  `'${value.replaceAll("'", `'\\''`)}'`;

export const authenticatedGit = (token: string, args: string) =>
  `${ISOLATED_GIT} -c http.https://github.com/.extraheader=${shellQuote(gitAuthHeader(token))} ${args}`;

export const memoryCapped = (command: string) =>
  `${PI_CGROUP_LAUNCHER} ${command}`;

const asidePath = (path: string) =>
  `${ASIDE_DIRECTORY}/${posix.basename(path)}`;

export const constructSetAsideScript = (paths: string[]) =>
  [
    `mkdir -p ${ASIDE_DIRECTORY}`,
    `{ mountpoint -q ${ASIDE_DIRECTORY} || mount -t tmpfs -o size=50% tmpfs ${ASIDE_DIRECTORY}; }`,
    ...paths.map(
      (path) => `{ [ ! -e ${path} ] || cp -a ${path} ${asidePath(path)}; }`,
    ),
  ].join(" && ");

export const constructPutBackScript = (paths: string[]) =>
  [
    ...paths.map(
      (path) =>
        `{ [ ! -e ${asidePath(path)} ] || { rm -rf ${path} && mv ${asidePath(path)} ${path}; }; }`,
    ),
    `umount ${ASIDE_DIRECTORY}`,
  ].join(" && ");

export const parseBranchRefs = (listing: string) =>
  listing
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref = "", sha = ""] = line.split(" ");

      return { ref, sha };
    });

export const keptFilePath = (taskId: string) =>
  `${KEPT_DIRECTORY}/${encodeURIComponent(taskId)}.json`;

export const constructSandboxTags = (
  { repository, model, secrets }: BootOptions,
  template: string,
) => ({
  repository,
  template,
  // INVARIANT: a sandbox keeps the network it booted with, so only tasks that need the same network
  // adopt each other's.
  network: createHash("sha256")
    .update(JSON.stringify([MODEL_PROVIDERS[model], secrets]))
    .digest("hex")
    .slice(0, 16),
});

export const sandboxNetwork = (
  provider: ModelProvider,
  secrets: SandboxSecret[],
): SandboxNetworkOpts => {
  const { host, header, valuePrefix, secretName } =
    PROVIDER_CREDENTIALS[provider];

  // WARNING: E2B applies only one rule set per host and never merges them, so every header a
  // host gets has to go in that host's one rule.
  const headersByHost = [
    { host, header, prefix: valuePrefix, secretName },
    ...secrets,
  ].reduce<Record<string, Record<string, string>>>(
    (byHost, secret) => ({
      ...byHost,
      [secret.host]: {
        ...byHost[secret.host],
        [secret.header]: `${secret.prefix}${Secret.fill(secret.secretName)}`,
      },
    }),
    {},
  );

  // WARNING: E2B only applies a host's rules when egress is filtered by domain, which requires
  // denying all IP traffic, so "*" keeps every HTTP and HTTPS host reachable while other ports close.
  return {
    allowOut: ({ rules }) => ["*", ...rules.keys()],
    denyOut: ({ allTraffic }) => [allTraffic],
    rules: Object.fromEntries(
      Object.entries(headersByHost).map(([ruleHost, headers]) => [
        ruleHost,
        [{ transform: { headers } }],
      ]),
    ),
  };
};

export const parseStatusPaths = (porcelain: string) =>
  porcelain
    .split("\n")
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).split(" -> ").at(-1) ?? "")
    .map((path) => path.replace(/^"(.*)"$/, "$1"));
