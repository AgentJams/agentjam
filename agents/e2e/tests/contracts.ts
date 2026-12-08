import { SUPPORTED_MODELS, type SupportedModel } from "@agentjam/lib-models";
import type { AgentProfile, JsonObject, Price } from "@agentjam/sdk";
import { expect } from "vitest";
import type { Proposal } from "./fakes.js";

const DEFAULT_MIN_AUTHORIZED_CENTS = 50;

export const publishedSkill = (
  { skills = [] }: AgentProfile,
  name: string | undefined,
) => {
  const skill = skills.find((published) => published.name === name);

  if (skill === undefined) {
    throw new Error(`No published skill is named ${name}`);
  }

  return skill;
};

export const heldCents = (price: Price | undefined) =>
  price === undefined
    ? 0
    : price.model === "flat"
      ? price.amountCents
      : (price.minAuthorizedCents ?? DEFAULT_MIN_AUTHORIZED_CENTS);

const parseInput = async (
  skill: ReturnType<typeof publishedSkill>,
  input: JsonObject,
) => {
  const parsed = await skill.input?.["~standard"].validate(input);

  return {
    issues: parsed?.issues,
    value:
      parsed && "value" in parsed ? (parsed.value as JsonObject) : undefined,
  };
};

export const expectFits = async (
  proposal: Proposal,
  profile: AgentProfile,
  model: SupportedModel | undefined,
) => {
  const skill = publishedSkill(profile, proposal.skill);
  const input = proposal.input ?? {};
  const { issues, value } = await parseInput(skill, input);

  expect(issues, `the input ${proposal.skill} was sent`).toBeUndefined();
  expect(input.model, `the model ${proposal.skill} was sent`).toBe(model);
  expect(value?.model, `the model ${proposal.skill} read`).toBe(model);

  if (model !== undefined) {
    for (const choice of SUPPORTED_MODELS) {
      const other = await parseInput(skill, { ...input, model: choice });

      expect(other.issues, `${proposal.skill} on ${choice}`).toBeUndefined();
      expect(other.value?.model, `${proposal.skill} on ${choice}`).toBe(choice);
    }
  }

  if (proposal.trigger !== undefined) {
    expect(Object.keys(skill.triggers ?? {})).toContain(proposal.trigger.name);
  }

  if (proposal.maxPriceCents !== undefined) {
    expect(proposal.maxPriceCents).toBeGreaterThanOrEqual(
      heldCents(skill.price),
    );
  }

  return value;
};

export const attachmentNames = ({ attachments = [] }: Proposal) =>
  attachments.map(({ name }) => name);
