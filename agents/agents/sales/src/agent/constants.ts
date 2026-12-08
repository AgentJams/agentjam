export const AGENT_NAME = "sales";

export const ENRICH_PERSON_SKILL = "enrich-person";
export const PROSPECT_SKILL = "prospect";
export const VERIFY_EMAIL_SKILL = "verify-email";
export const DRAFT_OUTREACH_SKILL = "draft-outreach";
export const ACCOUNT_BRIEF_SKILL = "account-brief";
export const EXPORT_SKILL = "export";
export const REFRESH_LIST_SKILL = "refresh-list";

export const MARKUP_BPS = 2000;

export const ENRICH_PERSON_MIN_AUTHORIZED_CENTS = 50;
export const PROSPECT_MIN_AUTHORIZED_CENTS = 150;
export const VERIFY_EMAIL_MIN_AUTHORIZED_CENTS = 50;
export const DRAFT_OUTREACH_MIN_AUTHORIZED_CENTS = 100;
export const ACCOUNT_BRIEF_MIN_AUTHORIZED_CENTS = 150;
export const EXPORT_MIN_AUTHORIZED_CENTS = 50;
export const REFRESH_LIST_MIN_AUTHORIZED_CENTS = 50;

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
