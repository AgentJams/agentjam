import { mapWithConcurrency } from "@agentjam/lib-utils";
import { accept, reject } from "@agentjam/sdk";
import { z } from "zod";
import { ENRICHMENT_CONCURRENCY } from "../../enrichment/constants.js";
import { VerificationServices } from "../../verification/services.js";
import {
  MAX_BATCH_EMAILS,
  VERIFY_EMAIL_PRICE,
  VERIFY_EMAIL_SKILL,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { describeSkill, resultArtifact } from "../utils.js";

const verifyEmailInputSchema = z.object({
  emails: z.array(z.email()).min(1).max(MAX_BATCH_EMAILS),
});

export const verifyEmail = defineSkill({
  name: VERIFY_EMAIL_SKILL,
  description: describeSkill({
    name: VERIFY_EMAIL_SKILL,
    summary: `Checks whether up to ${MAX_BATCH_EMAILS} email addresses can receive mail.`,
    result:
      '{"results":[{"email","status":"valid|catch_all|unknown|risky|invalid"}]}',
  }),
  input: verifyEmailInputSchema,
  price: VERIFY_EMAIL_PRICE,
  consider: () =>
    VerificationServices.isConfigured()
      ? accept()
      : reject("Email verification isn't available right now"),
  perform: async (task) =>
    resultArtifact(VERIFY_EMAIL_SKILL, {
      results: await mapWithConcurrency(
        task.input.emails,
        ENRICHMENT_CONCURRENCY,
        async (email) => ({
          email,
          status: await VerificationServices.verify(email, task),
        }),
      ),
    }),
});
