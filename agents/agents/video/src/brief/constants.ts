export const COLOR_ROLES = ["accent", "ink", "surface", "extra"] as const;
export const FONT_ROLES = ["display", "body"] as const;
export const ANCHOR_KINDS = ["phrase", "time", "video"] as const;
export const VERDICTS = ["open", "pass", "fail"] as const;
export const ROW_ID = /^d\d+$/;

export const MAX_BRIEF_DRAFTS = 2;
export const MAX_DIRECTIONS = 60;

// INVARIANT: template/studio/check.py reads tokens by these names from project/tokens.css, and the
// starters in skills/ set their colours and type from them.
export const DEFAULT_COLORS = {
  ink: "#ffffff",
  accent: "#f5c542",
  surface: "#101012",
} as const;

export const DEFAULT_FONTS = { display: "Montserrat", body: "Inter" } as const;
export const SAFE_MARGIN_PX = 96;

export const NAMED_COLORS: Record<string, string> = {
  white: "#ffffff",
  black: "#000000",
};

// WARNING: a phrase can be said more than once, so a direction is placed at the first take that
// starts no earlier than this many seconds before the direction placed just ahead of it.
export const ANCHOR_ORDER_SLACK_SECONDS = 0.5;

export const UNTIMED_ANCHOR_SECONDS = 4;
