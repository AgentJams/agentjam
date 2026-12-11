import { AgentJamError } from "./errors.js";
import type { AttachmentRef, TaskRecapRef } from "./protocol.js";
import { assertSubscriptions } from "./subscriptions.js";
import type {
  AgentCard,
  AttachmentMatch,
  AttachmentRequirement,
  AttachmentRequirements,
  PriceRate,
  RunMode,
  SkillCard,
} from "./types.js";

/** What the network checks a proposal against its executor's card by, whether it arrived as a proposal or an envelope. */
export type ProposedWork = {
  from: string;
  skill?: string | undefined;
  cron?: unknown;
  trigger?: unknown;
  prepare?: true | undefined;
};

/** A file as attachment requirements match it, by its name and MIME type. */
export type NamedFile = {
  name?: string | undefined;
  mimeType?: string | undefined;
};

/** The files a proposal offers its skill's attachment requirements: the ones it attaches, and the file artifacts of the task it follows up on. */
export type OfferedFiles<File extends NamedFile = NamedFile> = {
  attached: File[];
  previous: File[];
};

const requirementKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const maxRequirements = 10;

const maxMatches = 20;

const maxDescription = 500;

const maxRates = 12;

const maxRateItem = 60;

const maxRateUnit = 40;

const maxPriceNote = 500;

const previousChoice = "a matching file the followed-up task delivered";

const runModes: Record<RunMode, { shape: string; refusal: string }> = {
  oneOff: {
    shape: "a one-off task",
    refusal: "it can't run as a one-off task",
  },
  cron: {
    shape: "a cron schedule",
    refusal: "it can't be scheduled on a cron",
  },
  trigger: {
    shape: "a triggered schedule",
    refusal: "it can't be scheduled on a trigger",
  },
};

const joinChoices = (choices: string[]) =>
  choices.length < 2
    ? choices.join("")
    : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`;

/** Returns how proposed work runs: on a trigger, on a cron, or once. */
export const getRunMode = ({ cron, trigger }: ProposedWork): RunMode => {
  if (trigger) return "trigger";

  return cron ? "cron" : "oneOff";
};

const findRunModeProblem = (
  { name, runsAs }: SkillCard,
  work: ProposedWork,
) => {
  const mode = getRunMode(work);
  if (!runsAs || runsAs.includes(mode)) return undefined;

  const shapes = runsAs.map((allowed) => runModes[allowed].shape);

  return `The "${name}" skill runs only as ${joinChoices(shapes)}, so ${runModes[mode].refusal}`;
};

const describeSkill = ({ name, description }: SkillCard) => {
  const sentence = /^.*?[.!?](?=\s|$)/s.exec(description.trim())?.[0];
  const summary = sentence ?? description.trim();

  return summary === "" ? `"${name}"` : `"${name}" (${summary})`;
};

/**
 * Describes why a proposal must name one of an agent's skills, listing each with its description's first sentence.
 *
 * @param agent The agent the proposal is for.
 * @param skills The skills the proposer can see.
 * @returns The refusal the requester reads.
 */
export const describeMissingSkill = (agent: string, skills: SkillCard[]) =>
  `"${agent}" charges for its skills, so propose again with skill set to one of: ${skills.map(describeSkill).join(", ")}`;

/** Returns the skills of the agent with `card` that `viewer` can see and propose, leaving out the private ones of other agents. */
export const listVisibleSkills = (card: AgentCard, viewer: string) =>
  card.skills.filter(
    ({ visibility }) => visibility !== "private" || viewer === card.name,
  );

const stripParameters = (mimeType: string) =>
  mimeType.split(";")[0]!.trim().toLowerCase();

const isMimeTypeMatching = (mimeType: string, pattern: string) => {
  const type = stripParameters(mimeType);
  const wanted = stripParameters(pattern);

  return wanted.endsWith("/*")
    ? type.startsWith(wanted.slice(0, -1))
    : type === wanted;
};

const isMatching = ({ name, mimeType }: NamedFile, match: AttachmentMatch) =>
  "extension" in match
    ? (name ?? "").toLowerCase().endsWith(match.extension.toLowerCase())
    : mimeType !== undefined && isMimeTypeMatching(mimeType, match.mimeType);

/**
 * Matches each of a skill's attachment requirements to the first attached file that meets it, or else, when the
 * requirement allows it, to the first file artifact of the followed-up task that does.
 *
 * @returns The file that met each requirement by key, and the requirements no file met.
 */
export const matchRequirements = <File extends NamedFile>(
  requirements: AttachmentRequirements | undefined,
  { attached, previous }: OfferedFiles<File>,
) => {
  const included: Record<string, File> = {};
  const unmet: [string, AttachmentRequirement][] = [];

  for (const [key, requirement] of Object.entries(
    requirements?.mustInclude ?? {},
  )) {
    const isMeeting = (file: File) =>
      requirement.anyOf.some((match) => isMatching(file, match));
    const file =
      attached.find(isMeeting) ??
      (requirement.orPreviousArtifact ? previous.find(isMeeting) : undefined);

    if (file) included[key] = file;
    else unmet.push([key, requirement]);
  }

  return { included, unmet };
};

/** Returns the files a proposal envelope offers its skill's attachment requirements. */
export const listOfferedFiles = ({
  attachments = [],
  previous,
}: {
  attachments?: AttachmentRef[] | undefined;
  previous?: TaskRecapRef | undefined;
}): OfferedFiles => ({
  attached: attachments,
  previous: previous?.artifacts.filter(({ kind }) => kind === "file") ?? [],
});

const describeRequirement = ([key, requirement]: [
  string,
  AttachmentRequirement,
]) => {
  const choices = requirement.anyOf.map((match) =>
    "extension" in match ? match.extension : match.mimeType,
  );
  if (requirement.orPreviousArtifact) choices.push(previousChoice);

  return `"${key}" (${requirement.description}), which accepts ${joinChoices(choices)}`;
};

const findAttachmentProblem = (skill: SkillCard, offered: OfferedFiles) => {
  const { unmet } = matchRequirements(skill.attachments, offered);
  if (unmet.length === 0) return undefined;

  return `The "${skill.name}" skill needs attachments the proposal doesn't include: ${unmet.map(describeRequirement).join("; ")}`;
};

/**
 * Returns why the network refuses work proposed to the agent with `card` before the agent sees it, judged by the card
 * and the files the proposal offers, or undefined when it doesn't. A preparation only needs to name a skill the agent has.
 */
export const findProposalProblem = (
  card: AgentCard,
  work: ProposedWork,
  offered: OfferedFiles,
): string | undefined => {
  const skill = listVisibleSkills(card, work.from).find(
    ({ name }) => name === work.skill,
  );
  if (work.skill !== undefined && !skill) {
    return `"${card.name}" has no "${work.skill}" skill`;
  }
  if (!skill || work.prepare) return undefined;

  return (
    findRunModeProblem(skill, work) ?? findAttachmentProblem(skill, offered)
  );
};

const findRunModesProblem = ({ name, runsAs, triggers }: SkillCard) => {
  if (!runsAs) return undefined;
  if (runsAs.length === 0 || new Set(runsAs).size < runsAs.length) {
    return `The "${name}" skill must list each of its run modes once`;
  }

  const unknown = runsAs.find((mode) => !Object.hasOwn(runModes, mode));
  if (unknown !== undefined) {
    return `The "${name}" skill lists the unknown run mode "${unknown}"`;
  }

  return runsAs.includes("trigger") && !triggers?.length
    ? `The "${name}" skill runs on a trigger, so it must declare at least one`
    : undefined;
};

const findMatchProblem = (
  name: string,
  key: string,
  match: AttachmentMatch,
) => {
  if ("extension" in match) {
    return match.extension.startsWith(".") && match.extension.length > 1
      ? undefined
      : `The "${name}" skill's "${key}" attachment lists the extension "${match.extension}", which must start with a dot`;
  }

  return match.mimeType.includes("/")
    ? undefined
    : `The "${name}" skill's "${key}" attachment lists "${match.mimeType}", which isn't a MIME type`;
};

const findRequirementProblem = (
  name: string,
  [key, { description, anyOf }]: [string, AttachmentRequirement],
) => {
  if (!requirementKey.test(key)) {
    return `The "${name}" skill's attachment key "${key}" must be 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit`;
  }

  if (description.length > maxDescription) {
    return `The "${name}" skill's "${key}" attachment description must be at most ${maxDescription} characters`;
  }

  if (anyOf.length === 0 || anyOf.length > maxMatches) {
    return `The "${name}" skill's "${key}" attachment must accept from 1 to ${maxMatches} file types`;
  }

  return anyOf
    .map((match) => findMatchProblem(name, key, match))
    .find((problem) => problem !== undefined);
};

const findRequirementsProblem = ({ name, attachments }: SkillCard) => {
  const requirements = Object.entries(attachments?.mustInclude ?? {});
  if (requirements.length > maxRequirements) {
    return `The "${name}" skill must require at most ${maxRequirements} attachments`;
  }

  return requirements
    .map((requirement) => findRequirementProblem(name, requirement))
    .find((problem) => problem !== undefined);
};

const isCents = (value: number) => Number.isFinite(value) && value >= 0;

const findRateProblem = (name: string, { item, unit, cents }: PriceRate) => {
  if (item.length === 0 || item.length > maxRateItem) {
    return `The "${name}" skill's rates must name their item in 1 to ${maxRateItem} characters`;
  }

  if (unit.length === 0 || unit.length > maxRateUnit) {
    return `The "${name}" skill's "${item}" rate must name its unit in 1 to ${maxRateUnit} characters`;
  }

  return isCents(cents)
    ? undefined
    : `The "${name}" skill's "${item}" rate must charge a finite number of cents of at least 0`;
};

const isTypicalRange = ({ low, high }: { low: number; high: number }) =>
  isCents(low) && Number.isFinite(high) && low <= high;

const findPriceProblem = ({ name, price }: SkillCard) => {
  if (price?.model !== "metered") return undefined;

  const { holdCents, rates = [], typicalCents, note } = price;
  if (holdCents !== undefined && !(isCents(holdCents) && holdCents > 0)) {
    return `The "${name}" skill's holdCents must be a finite number of cents above 0`;
  }

  if (typicalCents !== undefined && !isTypicalRange(typicalCents)) {
    return `The "${name}" skill's typicalCents must have a low of at least 0 and no higher than its high`;
  }

  if (note !== undefined && note.length > maxPriceNote) {
    return `The "${name}" skill's price note must be at most ${maxPriceNote} characters`;
  }

  if (rates.length > maxRates) {
    return `The "${name}" skill must list at most ${maxRates} rates`;
  }

  return rates
    .map((rate) => findRateProblem(name, rate))
    .find((problem) => problem !== undefined);
};

/**
 * Checks the skills an agent publishes follow the network's rules.
 *
 * @throws {AgentJamError} If a skill breaks one, saying how.
 */
export const assertSkillCards = (skills: SkillCard[]) => {
  for (const card of skills) {
    const problem =
      findRunModesProblem(card) ??
      findRequirementsProblem(card) ??
      findPriceProblem(card);
    if (problem) throw new AgentJamError(problem);
  }

  assertSubscriptions(skills);
};
