import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import type { Proposal, TriggerSchedule, Verdict } from "../src/index.js";
import {
  accept,
  defineSkill,
  defineTrigger,
  MemoryRelay,
  reject,
} from "../src/index.js";
import { launch } from "./helpers.js";

type CiFailedConfig = { branch: string };

const ciFailedConfigSchema = z.object({
  branch: z
    .string()
    .trim()
    .refine((branch) => !branch.includes(" "), "Branches have no spaces"),
});

const checkBranch = (branch: string): Verdict =>
  branch === "main" ? accept() : reject(`Only main, not ${branch}`);

/** Connects a "fixer" whose skill runs on a typed "ci_failed" trigger, along with an "alice" to schedule it. */
const serveFixer = async () => {
  const watched: TriggerSchedule<CiFailedConfig>[] = [];
  const proposals: Proposal[] = [];
  const watch = (schedule: TriggerSchedule<CiFailedConfig>) => {
    watched.push(schedule);
  };
  const fixCi = defineSkill({
    name: "fix-ci",
    description: "Fixes failing CI",
    runsAs: ["trigger"],
    triggers: {
      ci_failed: defineTrigger({
        description: "CI fails on a branch",
        config: ciFailedConfigSchema,
        onScheduleActive: watch,
      }),
    },
    consider: (proposal) => {
      proposals.push(proposal);
      const { trigger } = proposal;

      return trigger?.name === "ci_failed"
        ? checkBranch(trigger.config.branch)
        : accept();
    },
    perform: () => "Fixed",
  });
  const network = new MemoryRelay();
  const fixer = await launch({ name: "fixer", network, skills: [fixCi] });
  const alice = await launch({ name: "alice", network });

  return { fixer, alice, watched, proposals };
};

describe("typed trigger configs", () => {
  it("publish their schema's JSON Schema on the card", async () => {
    const { fixer } = await serveFixer();

    expect(fixer.card.skills[0]?.triggers).toEqual([
      {
        name: "ci_failed",
        description: "CI fails on a branch",
        config: expect.objectContaining({
          type: "object",
          properties: { branch: { type: "string" } },
          required: ["branch"],
        }),
      },
    ]);
  });

  it("hand consider and onScheduleActive the config the schema parsed", async () => {
    const { alice, watched, proposals } = await serveFixer();

    const schedule = await alice.schedule("fixer", "Fix CI", {
      skill: "fix-ci",
      trigger: { name: "ci_failed", config: { branch: "  main  " } },
    });
    await vi.waitFor(() => expect(watched).toHaveLength(1));

    expect(proposals.map(({ trigger }) => trigger)).toEqual([
      { name: "ci_failed", config: { branch: "main" } },
    ]);
    expect(watched[0]).toMatchObject({
      id: schedule.id,
      config: { branch: "main" },
    });
  });

  it("reject a config the schema refuses before consider sees it", async () => {
    const { alice, proposals } = await serveFixer();

    await expect(
      alice.schedule("fixer", "Fix CI", {
        skill: "fix-ci",
        trigger: { name: "ci_failed", config: { branch: "my branch" } },
      }),
    ).rejects.toThrow(
      `Config for the "ci_failed" trigger doesn't match its schema: config/branch: Branches have no spaces`,
    );
    expect(proposals).toEqual([]);
  });

  it("let consider refuse by the parsed config", async () => {
    const { alice } = await serveFixer();

    await expect(
      alice.schedule("fixer", "Fix CI", {
        skill: "fix-ci",
        trigger: { name: "ci_failed", config: { branch: "dev" } },
      }),
    ).rejects.toThrow("Only main, not dev");
  });

  it("type each trigger's config in consider by its name", () => {
    defineSkill({
      name: "typed",
      description: "Types its triggers",
      triggers: {
        ci_failed: defineTrigger({
          description: "CI fails",
          config: ciFailedConfigSchema,
          onScheduleActive: (schedule) => {
            expectTypeOf(schedule.config).toEqualTypeOf<CiFailedConfig>();
          },
        }),
        deployed: defineTrigger({
          description: "A deploy finishes",
          config: { type: "object" },
          onScheduleActive: () => {},
        }),
      },
      consider: ({ trigger }) => {
        expectTypeOf(trigger?.name).toEqualTypeOf<
          "ci_failed" | "deployed" | undefined
        >();
        if (trigger?.name === "ci_failed") {
          expectTypeOf(trigger.config).toEqualTypeOf<CiFailedConfig>();
        }

        return accept();
      },
    });
  });
});
