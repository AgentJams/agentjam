import type { Attachment, TaskRecap } from "@agentjam/sdk";
import { z } from "zod";
import { BUNDLE_VERSION } from "./constants.js";

const bundledFindingSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string(),
  severity: z.string(),
  url: z.string(),
  summary: z.string(),
  fix: z.string(),
  repro: z.string(),
  script: z.string(),
});

/** What `sec bundle` gathers of a finished test, as `template/sec/retest.py` writes and reads it. */
export const gatheredBundleSchema = z.object({
  version: z.literal(BUNDLE_VERSION),
  origin: z.string(),
  findings: z.array(bundledFindingSchema),
  map: z.record(z.string(), z.unknown()),
});

/**
 * A gathered bundle with the test it came from written into it, so no two tests deliver the same
 * bundle, even when they found the same things on the same website.
 */
export const retestBundleSchema = gatheredBundleSchema.extend({
  test: z.object({ requester: z.string(), taskId: z.string() }),
});

const retestResultSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string(),
  severity: z.string(),
  url: z.string(),
  fix: z.string(),
  reproduced: z.boolean(),
  exitCode: z.number(),
  output: z.string(),
  seconds: z.number(),
});

/** What `sec retest` writes: whether each finding's script still exits 0 against the website. */
export const retestOutcomeSchema = z.object({
  origin: z.string(),
  retestedAt: z.string(),
  results: z.array(retestResultSchema),
});

export type GatheredBundle = z.infer<typeof gatheredBundleSchema>;

export type RetestBundle = z.infer<typeof retestBundleSchema>;

export type RetestResult = z.infer<typeof retestResultSchema>;

export type RetestOutcome = z.infer<typeof retestOutcomeSchema>;

/** A finished test as the agent recorded it when it delivered the test's bundle. */
export interface KeptTestRecord {
  /** The SHA-256 of the bundle's text exactly as it was delivered. */
  bundleHash: string;
  requester: string;
  taskId: string;
  /** The human the test was run for, or `guest:<agent>` for a chain no human started. */
  principal: string;
  /** The origin the original test was authorized for, which is the only one a retest reaches. */
  origin: string;
  /** How many test accounts the original test was given, which its scripts may sign in with again. */
  accounts: number;
}

/** Who asks for a retest and what they sent with it, which a proposal and a task both carry. */
export interface RetestRequest {
  principal: string;
  previous?: TaskRecap | undefined;
  attachments: Attachment[];
}

/** A retest its requester may have: the original test's record, and the bundle it delivered. */
export interface AuthorizedRetest {
  test: KeptTestRecord;
  bundle: RetestBundle;
  /** The bundle's text, as delivered. */
  text: string;
}
