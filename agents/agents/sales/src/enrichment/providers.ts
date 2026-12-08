import {
  APOLLO_MATCH_COST_CENTS,
  HUNTER_FINDER_COST_CENTS,
  PROSPEO_ENRICH_COST_CENTS,
} from "../costs/constants.js";
import { fetchJson } from "../shared/utils.js";
import {
  APOLLO_LOCKED_EMAIL_MARKER,
  APOLLO_MATCH_URL,
  HUNTER_FINDER_URL,
  PROSPEO_ENRICH_URL,
} from "./constants.js";
import type {
  ApolloMatchResponse,
  EnrichmentProvider,
  HunterFinderResponse,
  ProspeoEnrichResponse,
} from "./types.js";
import {
  apolloEmailStatus,
  hunterEmailStatus,
  joinLocation,
  prospeoEmailStatus,
} from "./utils.js";

const apollo: EnrichmentProvider = {
  name: "apollo",
  costCents: APOLLO_MATCH_COST_CENTS,
  isConfigured: () => Boolean(process.env.APOLLO_API_KEY),
  canEnrich: ({ linkedinUrl, companyDomain, company }) =>
    Boolean(linkedinUrl || companyDomain || company),
  enrich: async (person) => {
    const response = await fetchJson<ApolloMatchResponse>(APOLLO_MATCH_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.APOLLO_API_KEY ?? "",
      },
      body: JSON.stringify({
        first_name: person.firstName,
        last_name: person.lastName,
        linkedin_url: person.linkedinUrl,
        organization_name: person.company,
        domain: person.companyDomain,
      }),
    });

    const match = response?.person;

    if (!match) return undefined;

    const email =
      match.email && !match.email.includes(APOLLO_LOCKED_EMAIL_MARKER)
        ? {
            address: match.email,
            status: apolloEmailStatus(match.email_status),
          }
        : undefined;

    return {
      email,
      details: {
        title: match.title ?? undefined,
        headline: match.headline ?? undefined,
        linkedinUrl: match.linkedin_url ?? undefined,
        company: match.organization?.name ?? undefined,
        companyDomain: match.organization?.primary_domain ?? undefined,
        location: joinLocation(match.city, match.state, match.country),
      },
    };
  },
};

const prospeo: EnrichmentProvider = {
  name: "prospeo",
  costCents: PROSPEO_ENRICH_COST_CENTS,
  isConfigured: () => Boolean(process.env.PROSPEO_API_KEY),
  canEnrich: ({ linkedinUrl }) => Boolean(linkedinUrl),
  enrich: async (person) => {
    const response = await fetchJson<ProspeoEnrichResponse>(
      PROSPEO_ENRICH_URL,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-key": process.env.PROSPEO_API_KEY ?? "",
        },
        body: JSON.stringify({ data: { linkedin_url: person.linkedinUrl } }),
      },
      [400, 404],
    );

    const match = response?.person;

    if (!match) return undefined;

    const address = match.email?.email;
    const location = match.location;

    return {
      email: address
        ? { address, status: prospeoEmailStatus(match.email?.status) }
        : undefined,
      details: {
        title: match.current_job_title ?? undefined,
        headline: match.headline ?? undefined,
        linkedinUrl: match.linkedin_url ?? undefined,
        company: response.company?.name ?? undefined,
        companyDomain: response.company?.domain ?? undefined,
        location: joinLocation(
          location?.city,
          location?.state,
          location?.country,
        ),
        phone: match.mobile?.mobile ?? undefined,
      },
    };
  },
};

const hunter: EnrichmentProvider = {
  name: "hunter",
  costCents: HUNTER_FINDER_COST_CENTS,
  isConfigured: () => Boolean(process.env.HUNTER_API_KEY),
  canEnrich: ({ lastName, companyDomain, company }) =>
    Boolean(lastName && (companyDomain || company)),
  enrich: async (person) => {
    const query = new URLSearchParams({
      first_name: person.firstName,
      last_name: person.lastName,
      api_key: process.env.HUNTER_API_KEY ?? "",
      ...(person.companyDomain
        ? { domain: person.companyDomain }
        : { company: person.company ?? "" }),
    });

    const response = await fetchJson<HunterFinderResponse>(
      `${HUNTER_FINDER_URL}?${query}`,
    );

    const match = response?.data;

    if (!match) return undefined;

    return {
      email: match.email
        ? {
            address: match.email,
            status: hunterEmailStatus(match.verification?.status),
          }
        : undefined,
      details: {
        title: match.position ?? undefined,
        company: match.company ?? undefined,
        linkedinUrl: match.linkedin_url ?? undefined,
        phone: match.phone_number ?? undefined,
      },
    };
  },
};

export const ENRICHMENT_PROVIDERS: EnrichmentProvider[] = [
  apollo,
  prospeo,
  hunter,
];
