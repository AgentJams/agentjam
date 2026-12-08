import { mapWithConcurrency } from "@agentjam/lib-utils";
import { z } from "zod";
import { ENRICHMENT_CONCURRENCY } from "../../enrichment/constants.js";
import { EnrichmentServices } from "../../enrichment/services.js";
import {
  ENRICHED_PERSON_FORMAT,
  ENRICH_PERSON_MIN_AUTHORIZED_CENTS,
  ENRICH_PERSON_SKILL,
  MARKUP_BPS,
  MAX_BATCH_PEOPLE,
} from "../constants.js";
import { defineSkill, personSchema } from "../types.js";
import { describeSkill, resultArtifact } from "../utils.js";

const enrichPersonInputSchema = z.object({
  people: z
    .array(personSchema)
    .min(1)
    .max(MAX_BATCH_PEOPLE)
    .describe(
      `The people to enrich, one or up to ${MAX_BATCH_PEOPLE}, such as the rows of a CRM export`,
    ),
});

export const enrichPerson = defineSkill({
  name: ENRICH_PERSON_SKILL,
  description: describeSkill({
    name: ENRICH_PERSON_SKILL,
    summary:
      `Finds the email address and profile of one person or a list of up to ${MAX_BATCH_PEOPLE}, such as ` +
      "a CRM export. For each, it finds their LinkedIn profile when linkedinUrl is missing, asks Apollo, " +
      "Prospeo and Hunter in turn for a verified email, and finally guesses addresses at their company's " +
      "domain and verifies each guess.",
    result: `{"people":[${ENRICHED_PERSON_FORMAT}]}`,
  }),
  input: enrichPersonInputSchema,
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: ENRICH_PERSON_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  perform: async (task) => {
    const { people } = task.input;

    const count = people.length === 1 ? "1 person" : `${people.length} people`;

    const enriched = await task.step(
      `Enriching ${count}`,
      () =>
        mapWithConcurrency(people, ENRICHMENT_CONCURRENCY, (person) =>
          EnrichmentServices.enrich(person, task),
        ),
      { done: `Enriched ${count}` },
    );

    return resultArtifact(ENRICH_PERSON_SKILL, { people: enriched });
  },
});
