import { AgentDeclinedError } from "@agentjam/sdk";
import { createHash } from "node:crypto";
import type { Login } from "../blackbox/types.js";
import type { ProxyPolicy } from "../scope/types.js";
import { ACCOUNT_NAMES, HTML_ENTITIES, REDACTED } from "./constants.js";
import type { EnforcementStep } from "./types.js";

export const enforcementSteps = (output: string): EnforcementStep[] => {
  const line = output
    .split("\n")
    .findLast((candidate) => candidate.trim().startsWith('{"steps"'));

  try {
    const { steps } = JSON.parse(line ?? "") as { steps: EnforcementStep[] };

    return Array.isArray(steps) ? steps : [];
  } catch {
    return [];
  }
};

export const policyHash = (policy: ProxyPolicy) =>
  createHash("sha256").update(JSON.stringify(policy)).digest("hex");

const htmlEscaped = (text: string) =>
  text.replace(/[&<>"']/g, (character) => HTML_ENTITIES[character]!);

export const redacted = (text: string, secrets: string[]) =>
  secrets
    .filter((secret) => secret !== "")
    .flatMap((secret) => [
      secret,
      encodeURIComponent(secret),
      encodeURIComponent(secret).replaceAll("%20", "+"),
      JSON.stringify(secret).slice(1, -1),
      htmlEscaped(secret),
      Buffer.from(secret).toString("base64"),
    ])
    // INVARIANT: the longest form is replaced first, so a secret that holds another, such as
    // "username:password", is taken out whole rather than leaving its other half behind.
    .toSorted((first, second) => second.length - first.length)
    .reduce((cleaned, form) => cleaned.replaceAll(form, REDACTED), text);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

export const redactedValue = (
  value: unknown,
  secrets: string[],
  skippedKeys: string[] = [],
): unknown => {
  if (typeof value === "string") {
    return redacted(value, secrets);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactedValue(item, secrets, skippedKeys));
  }

  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, held]) => [
      key,
      skippedKeys.includes(key)
        ? held
        : redactedValue(held, secrets, skippedKeys),
    ]),
  );
};

export const secretsOf = (logins: Login[]) =>
  logins.flatMap(({ username, password }) => [
    password,
    `${username}:${password}`,
  ]);

export const accountsOf = (
  login: Login | undefined,
  secondLogin: Login | undefined,
): Login[] => {
  if (login === undefined && secondLogin !== undefined) {
    throw new AgentDeclinedError(
      "input.secondLogin is a second test account, to compare with the first. Propose the task again " +
        "with input.login set to the first one.",
    );
  }

  return [login, secondLogin].filter((account) => account !== undefined);
};

export const accountFile = (logins: Login[]) => ({
  // WARNING: the first account's fields are also the file's own, which is how a file with one
  // account was always written, so a script that reads the account without naming one gets the first.
  ...logins[0],
  accounts: Object.fromEntries(
    logins.map((login, index) => [ACCOUNT_NAMES[index], login]),
  ),
});
