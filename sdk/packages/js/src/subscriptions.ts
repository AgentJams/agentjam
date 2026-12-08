import { AgentJamError } from "./errors.js";
import type {
  ConnectionCard,
  Period,
  SkillCard,
  SkillSubscription,
} from "./types.js";
import { coversScopes } from "./vaults/vault.js";

type ScopedProvider = Pick<ConnectionCard, "provider" | "scopes">;

const periodUnits: readonly string[] = ["day", "week", "month"];

/** Returns the id of the schedule the subscription that the completed task `taskId` starts runs as. */
export const constructSubscriptionId = (taskId: string) =>
  `${taskId}:subscription`;

const isExpiry = (period: Period | undefined) =>
  period !== undefined &&
  Number.isInteger(period.count) &&
  period.count >= 1 &&
  period.count <= 365 &&
  periodUnits.includes(period.unit);

const kindOf = ({ kind = "oauth" }: ConnectionCard) => kind;

/** Whether `offered` is for `needed`'s provider with every scope it needs, counting no implied scopes, as the network does. */
const coversProvider = (offered: ScopedProvider, needed: ScopedProvider) =>
  offered.provider === needed.provider &&
  coversScopes(offered.scopes, needed.scopes, {});

/** Whether each option a task may be pinned to through `offered` is one `needed` takes. */
const coversOptions = (
  offered: ScopedProvider[] = [],
  needed: ScopedProvider[] = [],
) =>
  offered.every((option) =>
    needed.some((wanted) => coversProvider(option, wanted)),
  );

const servesConnection = (offered: ConnectionCard, needed: ConnectionCard) =>
  kindOf(offered) === kindOf(needed) &&
  coversProvider(offered, needed) &&
  coversOptions(offered.options, needed.options);

const describeProblem = (
  { name, connections = [] }: SkillCard,
  { skill, trigger, expiresAfter }: SkillSubscription,
  skills: SkillCard[],
) => {
  if (skill === name) {
    return `The "${name}" skill can't subscribe its requesters to a trigger of its own`;
  }

  const subscribed = `The "${name}" skill subscribes to the "${skill}" skill`;
  const target = skills.find((card) => card.name === skill);
  if (!target) return `${subscribed}, which the agent doesn't have`;
  if (!target.triggers?.some((card) => card.name === trigger)) {
    return `The "${name}" skill subscribes to the "${trigger}" trigger, which the "${skill}" skill doesn't declare`;
  }

  const isServed = (needed: ConnectionCard) =>
    connections.some((offered) => servesConnection(offered, needed));
  if (!(target.connections ?? []).every(isServed)) {
    return `${subscribed}, so it must declare every connection the "${skill}" skill needs`;
  }

  return isExpiry(expiresAfter)
    ? undefined
    : `The "${name}" skill's subscription must expire after a whole number from 1 to 365 days, weeks or months`;
};

/**
 * Checks that each skill's `subscribes` names a trigger of another of the agent's skills, whose every connection it
 * declares too with at least the same scopes, and expires after 1 to 365 days, weeks or months, as the network requires.
 *
 * @throws {AgentJamError} If a skill's `subscribes` breaks one of those rules.
 */
export const assertSubscriptions = (skills: SkillCard[]) => {
  for (const card of skills) {
    const problem =
      card.subscribes && describeProblem(card, card.subscribes, skills);
    if (problem) throw new AgentJamError(problem);
  }
};
