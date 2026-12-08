import type { EmailStatus } from "../verification/types.js";

export type ProviderName = "apollo" | "prospeo" | "hunter";

export type EmailSource = ProviderName | "pattern_guess";

export type EnrichmentStepName =
  EmailSource | "linkedin_lookup" | "domain_lookup";

export type StepOutcome = "found" | "not_found" | "skipped" | "failed";

export interface EmailFinding {
  address: string;
  status: EmailStatus;
  source: EmailSource;
}

export interface PersonDetails {
  title?: string | undefined;
  company?: string | undefined;
  companyDomain?: string | undefined;
  linkedinUrl?: string | undefined;
  location?: string | undefined;
  headline?: string | undefined;
  phone?: string | undefined;
}

export interface EnrichmentStep {
  step: EnrichmentStepName;
  outcome: StepOutcome;
  detail?: string | undefined;
}

export interface EnrichedPerson extends PersonDetails {
  name: string;
  firstName: string;
  lastName: string;
  email: EmailFinding | null;
  alternateEmails: EmailFinding[];
  enrichmentTrace: EnrichmentStep[];
}

export interface ProviderMatch {
  email?: { address: string; status: EmailStatus | undefined } | undefined;
  details: PersonDetails;
}

export interface EnrichmentProvider {
  name: ProviderName;
  costCents: number;
  isConfigured(): boolean;
  canEnrich(person: EnrichedPerson): boolean;
  enrich(person: EnrichedPerson): Promise<ProviderMatch | undefined>;
}

type Nullable<T> = T | null | undefined;

export interface ApolloMatchResponse {
  person?: Nullable<{
    email?: Nullable<string>;
    email_status?: Nullable<string>;
    title?: Nullable<string>;
    headline?: Nullable<string>;
    linkedin_url?: Nullable<string>;
    city?: Nullable<string>;
    state?: Nullable<string>;
    country?: Nullable<string>;
    organization?: Nullable<{
      name?: Nullable<string>;
      primary_domain?: Nullable<string>;
    }>;
  }>;
}

export interface ProspeoEnrichResponse {
  person?: Nullable<{
    current_job_title?: Nullable<string>;
    headline?: Nullable<string>;
    linkedin_url?: Nullable<string>;
    location?: Nullable<{
      city?: Nullable<string>;
      state?: Nullable<string>;
      country?: Nullable<string>;
    }>;
    email?: Nullable<{ email?: Nullable<string>; status?: Nullable<string> }>;
    mobile?: Nullable<{ mobile?: Nullable<string> }>;
  }>;
  company?: Nullable<{ name?: Nullable<string>; domain?: Nullable<string> }>;
}

export interface HunterFinderResponse {
  data?: Nullable<{
    email?: Nullable<string>;
    position?: Nullable<string>;
    company?: Nullable<string>;
    linkedin_url?: Nullable<string>;
    phone_number?: Nullable<string>;
    verification?: Nullable<{ status?: Nullable<string> }>;
  }>;
}
