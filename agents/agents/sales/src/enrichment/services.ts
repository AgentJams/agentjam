import { errorMessage } from "@agentjam/lib-errors";
import type { BilledTask } from "@agentjam/lib-harness";
import { CompanyServices } from "../companies/services.js";
import { PeopleServices } from "../people/services.js";
import type { PersonQuery } from "../people/types.js";
import { VerificationServices } from "../verification/services.js";
import { ENRICHMENT_PROVIDERS } from "./providers.js";
import type {
  EmailFinding,
  EnrichedPerson,
  EnrichmentProvider,
  EnrichmentStep,
  EnrichmentStepName,
} from "./types.js";
import {
  createRecord,
  finishRecord,
  guessEmails,
  mergeDetails,
} from "./utils.js";

const record = (person: EnrichedPerson, step: EnrichmentStep) => {
  person.enrichmentTrace.push(step);
};

class Services {
  /**
   * Enriches a person with an email address and profile details through a waterfall: it finds the
   * person's LinkedIn profile if it's missing, asks each configured enrichment provider in turn until
   * one returns a verified email, and finally guesses addresses at the person's company domain and
   * verifies each guess.
   *
   * Postcondition: every lookup the waterfall tried, skipped or failed is listed in `enrichmentTrace`.
   *
   * @param query The person's name, plus whatever else is known about them.
   * @param task The task running the enrichment, which it bills.
   * @return The enriched record, whose email is null if no deliverable email was found.
   */
  public async enrich(
    query: PersonQuery,
    task: BilledTask,
  ): Promise<EnrichedPerson> {
    const person = createRecord(query);
    const findings: EmailFinding[] = [];

    await this.attempt(person, "linkedin_lookup", () =>
      this.lookUpProfile(person, task),
    );

    for (const provider of ENRICHMENT_PROVIDERS) {
      const finding = await this.askProvider(provider, person, task);

      if (finding) findings.push(finding);

      if (finding?.status === "valid") return finishRecord(person, findings);
    }

    if (findings.some(({ status }) => status === "catch_all")) {
      record(person, {
        step: "pattern_guess",
        outcome: "skipped",
        detail:
          "The domain accepts every address, so guesses can't be verified",
      });

      return finishRecord(person, findings);
    }

    await this.attempt(person, "domain_lookup", () =>
      this.lookUpDomain(person, task),
    );

    const guess = await this.attempt(person, "pattern_guess", () =>
      this.guessEmail(person, task),
    );

    return finishRecord(person, guess ? [...findings, guess] : findings);
  }

  private async attempt<T>(
    person: EnrichedPerson,
    step: EnrichmentStepName,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      record(person, { step, outcome: "failed", detail: errorMessage(error) });

      return undefined;
    }
  }

  private async lookUpProfile(person: EnrichedPerson, task: BilledTask) {
    if (person.linkedinUrl) return;

    const profile = await PeopleServices.findProfile(person, task);

    if (!profile) {
      record(person, { step: "linkedin_lookup", outcome: "not_found" });

      return;
    }

    mergeDetails(person, profile);

    record(person, {
      step: "linkedin_lookup",
      outcome: "found",
      detail: profile.linkedinUrl,
    });
  }

  private async askProvider(
    provider: EnrichmentProvider,
    person: EnrichedPerson,
    task: BilledTask,
  ): Promise<EmailFinding | undefined> {
    if (!provider.isConfigured() || !provider.canEnrich(person)) {
      record(person, { step: provider.name, outcome: "skipped" });

      return undefined;
    }

    return this.attempt(person, provider.name, async () => {
      const match = await provider.enrich(person);

      task.incrementCost(provider.costCents);

      if (match) mergeDetails(person, match.details);

      if (!match?.email) {
        record(person, { step: provider.name, outcome: "not_found" });

        return undefined;
      }

      const { address } = match.email;

      const status =
        match.email.status ??
        (await VerificationServices.verify(address, task));

      record(person, {
        step: provider.name,
        outcome: "found",
        detail: `${address} (${status})`,
      });

      return { address, status, source: provider.name };
    });
  }

  private async lookUpDomain(person: EnrichedPerson, task: BilledTask) {
    if (person.companyDomain) return;

    if (!person.company) {
      record(person, { step: "domain_lookup", outcome: "skipped" });

      return;
    }

    person.companyDomain = await CompanyServices.resolveDomain(
      person.company,
      task,
    );

    record(person, {
      step: "domain_lookup",
      outcome: person.companyDomain ? "found" : "not_found",
      detail: person.companyDomain,
    });
  }

  private async guessEmail(
    person: EnrichedPerson,
    task: BilledTask,
  ): Promise<EmailFinding | undefined> {
    const { firstName, lastName, companyDomain } = person;

    if (!VerificationServices.isConfigured() || !companyDomain || !lastName) {
      record(person, { step: "pattern_guess", outcome: "skipped" });

      return undefined;
    }

    for (const address of guessEmails(firstName, lastName, companyDomain)) {
      const status = await VerificationServices.verify(address, task);

      if (status === "valid" || status === "catch_all") {
        record(person, {
          step: "pattern_guess",
          outcome: "found",
          detail: `${address} (${status})`,
        });

        return { address, status, source: "pattern_guess" };
      }
    }

    record(person, { step: "pattern_guess", outcome: "not_found" });

    return undefined;
  }
}

export const EnrichmentServices = new Services();
