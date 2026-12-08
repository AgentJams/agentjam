import { describe, expect, it, vi } from "vitest";
import { EnrichmentServices } from "../src/enrichment/services.js";
import type { EnrichedPerson } from "../src/enrichment/types.js";
import { guessEmails } from "../src/enrichment/utils.js";
import { parseProfileTitle } from "../src/people/utils.js";
import {
  APOLLO_HOST,
  createBilledTask,
  HUNTER_HOST,
  linkedinHit,
  PROSPEO_HOST,
  requestedHosts,
  stubApis,
  stubSearch,
  zeroBounce,
  ZEROBOUNCE_HOST,
} from "./fakes.js";

const JANE = {
  name: "Jane Doe",
  company: "Acme",
  linkedinUrl: "https://www.linkedin.com/in/janedoe",
};

const configure = (...keys: string[]) => {
  for (const key of keys) vi.stubEnv(key, "test-key");
};

const traceOf = ({ enrichmentTrace }: EnrichedPerson) =>
  enrichmentTrace.map(({ step, outcome }) => `${step}:${outcome}`);

describe("the enrichment waterfall", () => {
  it("stops at the first provider that finds a verified email", async () => {
    configure("APOLLO_API_KEY", "PROSPEO_API_KEY", "HUNTER_API_KEY");

    const fetchMock = stubApis({
      [APOLLO_HOST]: () => ({
        person: {
          email: "jane@acme.com",
          email_status: "verified",
          title: "VP Sales",
          organization: { name: "Acme", primary_domain: "acme.com" },
        },
      }),
    });

    const { task, increments } = createBilledTask();
    const person = await EnrichmentServices.enrich(JANE, task);

    expect(person).toMatchObject({
      firstName: "Jane",
      lastName: "Doe",
      title: "VP Sales",
      companyDomain: "acme.com",
      email: { address: "jane@acme.com", status: "valid", source: "apollo" },
    });

    expect(traceOf(person)).toEqual(["apollo:found"]);
    expect(requestedHosts(fetchMock)).toEqual([APOLLO_HOST]);
    expect(increments).toEqual([3]);
  });

  it("skips unconfigured providers and verifies emails that come without a status", async () => {
    configure("PROSPEO_API_KEY", "HUNTER_API_KEY", "ZEROBOUNCE_API_KEY");

    stubApis({
      [PROSPEO_HOST]: () => ({
        person: { current_job_title: "VP Sales" },
        company: { name: "Acme", domain: "acme.com" },
      }),
      [HUNTER_HOST]: (url) => {
        expect(url.searchParams.get("domain")).toBe("acme.com");

        return { data: { email: "jane@acme.com" } };
      },
      [ZEROBOUNCE_HOST]: zeroBounce({ "jane@acme.com": "valid" }),
    });

    const person = await EnrichmentServices.enrich(
      JANE,
      createBilledTask().task,
    );

    expect(traceOf(person)).toEqual([
      "apollo:skipped",
      "prospeo:not_found",
      "hunter:found",
    ]);

    expect(person).toMatchObject({
      title: "VP Sales",
      email: { address: "jane@acme.com", status: "valid", source: "hunter" },
    });
  });

  it("guesses addresses and verifies each guess when no provider finds an email", async () => {
    configure("ZEROBOUNCE_API_KEY");

    const fetchMock = stubApis({
      [ZEROBOUNCE_HOST]: zeroBounce({ "jdoe@acme.com": "valid" }),
    });

    const person = await EnrichmentServices.enrich(
      { ...JANE, companyDomain: "https://www.acme.com/about" },
      createBilledTask().task,
    );

    expect(person.email).toEqual({
      address: "jdoe@acme.com",
      status: "valid",
      source: "pattern_guess",
    });

    expect(
      fetchMock.mock.calls.map(([input]) =>
        new URL(input).searchParams.get("email"),
      ),
    ).toEqual(["jane.doe@acme.com", "janedoe@acme.com", "jdoe@acme.com"]);
  });

  it("doesn't guess at a domain that accepts every address", async () => {
    configure("HUNTER_API_KEY", "ZEROBOUNCE_API_KEY");

    const fetchMock = stubApis({
      [HUNTER_HOST]: () => ({
        data: {
          email: "jane@acme.com",
          verification: { status: "accept_all" },
        },
      }),
    });

    const person = await EnrichmentServices.enrich(
      { ...JANE, companyDomain: "acme.com" },
      createBilledTask().task,
    );

    expect(person.email).toMatchObject({
      status: "catch_all",
      source: "hunter",
    });

    expect(traceOf(person)).toContain("pattern_guess:skipped");
    expect(requestedHosts(fetchMock)).toEqual([HUNTER_HOST]);
  });

  it("finds a missing LinkedIn profile and company domain before guessing", async () => {
    configure("ZEROBOUNCE_API_KEY");
    stubApis({ [ZEROBOUNCE_HOST]: zeroBounce() });

    const search = stubSearch((_, { category }) =>
      category === "people"
        ? [
            linkedinHit("Jane Doe - Engineer at Globex", "janedoe-globex"),
            linkedinHit("Jane Doe - VP Sales at Acme", "janedoe"),
            linkedinHit("John Smith - CTO at Acme", "johnsmith"),
          ]
        : [
            {
              title: "Acme",
              url: "https://www.linkedin.com/company/acme",
              text: "",
            },
            { title: "Acme", url: "https://www.acme.com", text: "" },
          ],
    );

    const person = await EnrichmentServices.enrich(
      { name: "Jane Doe", company: "Acme" },
      createBilledTask().task,
    );

    expect(person).toMatchObject({
      linkedinUrl: "https://www.linkedin.com/in/janedoe",
      title: "VP Sales",
      companyDomain: "acme.com",
      email: null,
    });

    expect(traceOf(person)).toEqual([
      "linkedin_lookup:found",
      "apollo:skipped",
      "prospeo:skipped",
      "hunter:skipped",
      "domain_lookup:found",
      "pattern_guess:not_found",
    ]);

    expect(search).toHaveBeenCalledTimes(2);
  });

  it("records a failing provider without failing the enrichment", async () => {
    configure("APOLLO_API_KEY", "HUNTER_API_KEY");

    stubApis({
      [APOLLO_HOST]: () => 500,
      [HUNTER_HOST]: () => ({
        data: { email: "jane@acme.com", verification: { status: "valid" } },
      }),
    });

    const person = await EnrichmentServices.enrich(
      JANE,
      createBilledTask().task,
    );

    expect(person.enrichmentTrace[0]).toEqual({
      step: "apollo",
      outcome: "failed",
      detail: "POST api.apollo.io failed with 500",
    });

    expect(person.email).toMatchObject({
      address: "jane@acme.com",
      source: "hunter",
    });
  });
});

describe("guessEmails", () => {
  it("normalizes names and lists the most common patterns first", () => {
    const guesses = guessEmails("José", "O'Brien", "acme.com");

    expect(guesses.slice(0, 3)).toEqual([
      "jose.obrien@acme.com",
      "joseobrien@acme.com",
      "jobrien@acme.com",
    ]);

    expect(guesses).toHaveLength(8);
  });
});

describe("parseProfileTitle", () => {
  it("splits a title written as 'role at company'", () => {
    expect(parseProfileTitle("Jane Doe - VP Sales at Acme | LinkedIn")).toEqual(
      {
        name: "Jane Doe",
        headline: "VP Sales at Acme",
        title: "VP Sales",
        company: "Acme",
      },
    );
  });

  it("splits a title written as 'role - company'", () => {
    expect(
      parseProfileTitle("Jane Doe - VP Sales - Acme | LinkedIn"),
    ).toMatchObject({
      name: "Jane Doe",
      title: "VP Sales",
      company: "Acme",
    });
  });
});
