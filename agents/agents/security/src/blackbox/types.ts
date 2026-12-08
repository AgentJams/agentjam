import type { Uploads } from "@agentjam/lib-harness";
import { modelChoiceSchema } from "@agentjam/lib-models";
import type { RestoredConversation } from "@agentjam/lib-traces";
import type { Attachment, IncomingTask } from "@agentjam/sdk";
import { z } from "zod";
import type { ApiSchema } from "../apischemas/types.js";
import type { GateRun } from "../gate/types.js";
import type { DeploymentOutcome, MergedChanges } from "../github/types.js";
import type { Enclosure } from "../sandbox/types.js";
import {
  MAX_INSTRUCTIONS_LENGTH,
  MAX_LOGIN_NOTES_LENGTH,
} from "./constants.js";

export const urlSchema = z
  .url()
  .describe(
    "The website to test, which must be on the public internet, at the default port of http or https " +
      "when it has a hostname. The test stays on this URL's origin",
  );

export const instructionsSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_INSTRUCTIONS_LENGTH)
  .describe(
    "What to test, such as the checkout form's input validation or whether one user can see another's orders",
  );

export const loginSchema = z.object({
  loginUrl: z
    .url()
    .optional()
    .describe(
      "The page with the login form, when the website doesn't link to it. It must be on the website's origin",
    ),
  username: z
    .string()
    .min(1)
    .describe("The username or email address to sign in with"),
  password: z.string().min(1).describe("The password to sign in with"),
  notes: z
    .string()
    .max(MAX_LOGIN_NOTES_LENGTH)
    .optional()
    .describe(
      "Anything else signing in needs, such as the account's role or a one-time code",
    ),
});

export const secondLoginSchema = loginSchema
  .optional()
  .describe(
    "A second test account, which must not be able to see the first account's data, so the test can " +
      "compare what the two are shown at the same address. It needs login to be set as well",
  );

export const mergedChangesInputSchema = z.object({
  url: urlSchema,
  instructions: instructionsSchema
    .optional()
    .describe("What to focus on beyond the merged changes, if anything"),
  login: loginSchema
    .optional()
    .describe(
      "A test account, so changes behind a login can be tested. Without one, they're reported as untested",
    ),
  secondLogin: secondLoginSchema,
  openPullRequest: z
    .boolean()
    .default(false)
    .describe(
      "Whether each run that finds bugs or vulnerabilities fixable in code has the coder agent open a pull request fixing them",
    ),
  ...modelChoiceSchema(
    undefined,
    "The model that tests the website, which the coder agent's pull requests run on too",
  ).shape,
});

export const loginRequirementSchema = z.object({
  requiresLogin: z
    .boolean()
    .describe("Whether the test can only be carried out while signed in"),
  reason: z.string().describe("Why, in one sentence"),
});

export type Login = z.infer<typeof loginSchema>;

export type MergedChangesInput = z.infer<typeof mergedChangesInputSchema>;

export type TestRequest = Omit<MergedChangesInput, "openPullRequest" | "model">;

export type LoginRequirement = z.infer<typeof loginRequirementSchema>;

export interface LoginAssessmentRequest {
  url: string;
  text: string;
  instructions: string | undefined;
}

export interface BlackBoxTestPlan {
  url: string;
  instructions: string | undefined;
  login: Login | undefined;
  /** A second account that shouldn't see the first's data, for comparing what the two are shown. */
  secondLogin?: Login | undefined;
  changes?: MergedChanges;
  deployment?: DeploymentOutcome;
  /** The API's schema the requester attached, whose endpoints `sec map` adds to the map. */
  schema?: ApiSchema | undefined;
  /** The requester's other files, from the task and the earlier tasks it follows up on, copied beside the project. */
  attachments?: Attachment[];
}

/** What a test runs with once its sandbox is held to its scope. */
export interface AssessmentSetup {
  enclosure: Enclosure;
  logins: Login[];
  /** The earlier test's conversation the test goes on from, if any. */
  restored: RestoredConversation | undefined;
}

/** What the test's director starts from. */
export interface DirectorSetup {
  enclosure: Enclosure;
  secrets: string[];
  restored: RestoredConversation | undefined;
}

/** What the director's first prompt describes besides the request. */
export interface PromptExtras {
  /** What `sec schema` printed of the attached schema, if one was. */
  described: string | undefined;
  uploads: Uploads;
}

export const finishInputSchema = z.object({});

/** A finished test, whose report and other files have been delivered to its task. */
export interface BlackBoxTestRun {
  /** The text of the delivered `security-report.md`. */
  report: string;
}

/** A test in progress: its task, its finish gate, and whether the gate has let it finish. */
export interface AssessmentRun {
  task: IncomingTask;
  gate: GateRun;
  finished: boolean;
  /** Whether the test was delivered as it stood, out of time, steps or refusals. */
  forced: boolean;
}
