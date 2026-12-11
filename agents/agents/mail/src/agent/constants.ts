import type { SupportedModel } from "@agentjam/lib-models";

export const AGENT_NAME = "mail";

export const MAIL_SKILL_HOLD_CENTS = 50;

export const CATEGORIZE_HOLD_CENTS = 1;

export const MAIL_PRICE_NOTE =
  "Raw model cost, with no markup. The rates are those of the model this agent runs by default.";

export const DEFAULT_MAIL_MODEL: SupportedModel = "gpt-6.1-sol";

export const DEFAULT_AUTO_DRAFT_MODEL: SupportedModel = "gpt-6-luna";

// WARNING: OpenAI's Decisions API only accepts gpt-6-luna, so the category and auto-draft filter decisions
// stay on it whatever MAIL_MODEL is.
export const DECISION_MODEL: SupportedModel = "gpt-6-luna";

export const MANAGE_INBOX_SKILL = "Manage Inbox";
export const AUTO_DRAFT_REPLIES_SKILL = "Auto Draft Replies";
export const CATEGORIZE_EMAILS_SKILL = "Categorize Emails";
export const DAILY_BRIEFING_SKILL = "Daily Briefing";
export const FOLLOW_UP_REMINDERS_SKILL = "Follow-up Reminders";
