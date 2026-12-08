export const MAIL_AGENT_NAME = "agentjam/mail";
export const MANAGE_INBOX_SKILL = "Manage Inbox";
export const MANAGE_INBOX_MAX_PRICE_CENTS = 300;

// INVARIANT: Manage Inbox is the only skill of the mail agent this agent calls, and the mail agent sends
// only when draft-outreach's allowSending, which the requester sets, is passed on as on.
export const MANAGE_INBOX_DELEGATE = {
  agent: MAIL_AGENT_NAME,
  skill: MANAGE_INBOX_SKILL,
};

export const PROSPECTS_ATTACHMENT_NAME = "prospects.json";
export const STYLE_GUIDE_ATTACHMENT_NAME = "cold-email.md";
export const EMAILS_ARTIFACT_NAME = "emails.json";

export const OUTREACH_BATCH_SIZE = 5;
export const OUTREACH_CONCURRENCY = 3;
export const MAX_OUTREACH_PROSPECTS = 25;
export const MAX_ANSWER_CHARS = 500;

export const MAX_SUBJECT_WORDS = 4;
export const MAX_BODY_WORDS = 120;
