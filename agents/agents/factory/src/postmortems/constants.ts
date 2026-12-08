import type { Budget } from "@agentjam/lib-harness";

export const POSTMORTEM_BUDGET: Budget = {
  targetMs: 5 * 60_000,
  ceilingMs: 10 * 60_000,
  maxCents: 100,
  pricedAt: "gpt-6-luna",
};

export const POSTMORTEM_STEP_BACKSTOP = 100;

export const MAX_WRITER_NUDGES = 2;

export const MAX_POSTMORTEM_REFUSALS = 3;

export const UNPACK_TIMEOUT_MS = 2 * 60_000;

export const POSTMORTEM_FILE = "postmortem.md";

export const POSTMORTEM_ARTIFACT_KEY = "postmortem";

export const POSTMORTEM_LOOP = "postmortem";

export const INCIDENT_FILE = "incident.md";

// INVARIANT: skills/postmortem-writing holds this starter, which tests/skills.test.ts checks, and
// the finish gate holds a postmortem to the sections it has.
export const POSTMORTEM_SKILL = "postmortem-writing";

export const POSTMORTEM_STARTER = "starters/postmortem.md";

export const SECTION_HEADING = /^## +(.+?) *$/gm;

// INVARIANT: the starter marks what to fill in with angle brackets, so one left in the document is
// a part nobody wrote. A link in angle brackets is not a placeholder.
export const PLACEHOLDER = /<(?!https?:)[A-Za-z][^<>\n]*>/g;

// INVARIANT: code quoted in a postmortem can hold angle brackets, such as a generic type, which
// are not placeholders.
export const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

export const MAX_SHOWN_PLACEHOLDERS = 3;

export const TIMELINE_SECTION = "Timeline";

export const ACTION_ITEMS_SECTION = "Action items";

export const CLOCK_TIME = /\b\d{1,2}:\d{2}\b/;

export const TABLE_SEPARATOR = /^\|[\s:|-]+\|$/;
