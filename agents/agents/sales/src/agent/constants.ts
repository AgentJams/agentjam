import {
  constructMeteredPrice,
  constructModelRates,
  constructSandboxRate,
} from "@agentjam/lib-costs";
import { DEFAULT_MODEL } from "@agentjam/lib-models";
import {
  APOLLO_MATCH_COST_CENTS,
  HUNTER_FINDER_COST_CENTS,
  PROSPEO_ENRICH_COST_CENTS,
  ZEROBOUNCE_VALIDATE_COST_CENTS,
} from "../costs/constants.js";
import { SANDBOX_MEMORY_MIB, SANDBOX_VCPUS } from "../sandbox/constants.js";

export const AGENT_NAME = "sales";

export const ENRICH_PERSON_SKILL = "enrich-person";
export const PROSPECT_SKILL = "prospect";
export const VERIFY_EMAIL_SKILL = "verify-email";
export const DRAFT_OUTREACH_SKILL = "draft-outreach";
export const ACCOUNT_BRIEF_SKILL = "account-brief";
export const EXPORT_SKILL = "export";
export const REFRESH_LIST_SKILL = "refresh-list";

const SKILL_RATES = [
  ...constructModelRates(DEFAULT_MODEL),
  constructSandboxRate(SANDBOX_VCPUS, SANDBOX_MEMORY_MIB / 1024),
  {
    item: "Apollo person match",
    unit: "match",
    cents: APOLLO_MATCH_COST_CENTS,
  },
  {
    item: "Prospeo enrichment",
    unit: "lookup",
    cents: PROSPEO_ENRICH_COST_CENTS,
  },
  {
    item: "Hunter email finder",
    unit: "lookup",
    cents: HUNTER_FINDER_COST_CENTS,
  },
  {
    item: "ZeroBounce validation",
    unit: "email",
    cents: ZEROBOUNCE_VALIDATE_COST_CENTS,
  },
];

const SKILL_PRICE_NOTE =
  "Raw model, sandbox and data-provider cost, plus what any research or mail task charges, with no " +
  "markup. The rates are the default model's, and other models bill at their own token prices.";

export const ENRICH_PERSON_PRICE = constructMeteredPrice({
  holdCents: 50,
  rates: SKILL_RATES,
  typicalCents: { low: 5, high: 30 },
  note: SKILL_PRICE_NOTE,
});

export const PROSPECT_PRICE = constructMeteredPrice({
  holdCents: 150,
  rates: SKILL_RATES,
  typicalCents: { low: 50, high: 300 },
  note: SKILL_PRICE_NOTE,
});

export const VERIFY_EMAIL_PRICE = constructMeteredPrice({
  holdCents: 50,
  rates: SKILL_RATES,
  typicalCents: { low: 1, high: 40 },
  note: SKILL_PRICE_NOTE,
});

export const DRAFT_OUTREACH_PRICE = constructMeteredPrice({
  holdCents: 100,
  rates: SKILL_RATES,
  typicalCents: { low: 10, high: 100 },
  note: SKILL_PRICE_NOTE,
});

export const ACCOUNT_BRIEF_PRICE = constructMeteredPrice({
  holdCents: 150,
  rates: SKILL_RATES,
  typicalCents: { low: 100, high: 500 },
  note: SKILL_PRICE_NOTE,
});

export const EXPORT_PRICE = constructMeteredPrice({
  holdCents: 50,
  rates: SKILL_RATES,
  typicalCents: { low: 1, high: 10 },
  note: SKILL_PRICE_NOTE,
});

export const REFRESH_LIST_PRICE = constructMeteredPrice({
  holdCents: 50,
  rates: SKILL_RATES,
  typicalCents: { low: 10, high: 200 },
  note: SKILL_PRICE_NOTE,
});

export const DEFAULT_PROSPECTS = 10;
export const MAX_PROSPECTS = 25;
export const DEFAULT_PEOPLE_RESULTS = 10;
export const MAX_PEOPLE_RESULTS = 25;
export const MAX_BATCH_PEOPLE = 50;
export const MAX_BATCH_EMAILS = 50;
export const MAX_LISTED_FIELD_CHARS = 500;
export const MAX_LISTED_NOTE_CHARS = 2000;

export const ENRICHED_PERSON_FORMAT =
  '{"name","firstName","lastName","title","company","companyDomain","linkedinUrl","location",' +
  '"headline","phone","email":{"address","status":"valid|catch_all|unknown|risky","source"}|null,' +
  '"alternateEmails":[...],"enrichmentTrace":[{"step","outcome","detail"}]}';

export const PROSPECT_REPORT_FORMAT = `{"icp":"...","prospects":[${ENRICHED_PERSON_FORMAT} plus "rationale" and "score"]}`;

export const LISTED_PERSON_FORMAT =
  '{"name","linkedinUrl","title","company","location","headline"}';
