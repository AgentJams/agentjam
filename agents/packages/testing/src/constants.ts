export const MOCK_USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 100, text: 100, reasoning: 0 },
};

export const MOCK_FINISH_REASON = { unified: "stop", raw: undefined } as const;

export const MAX_AGENT_DESCRIPTION_CHARS = 2000;

export const MAX_SKILL_DESCRIPTION_CHARS = 3000;

export const MIN_SKILL_DESCRIPTION_CHARS = 40;

// INVARIANT: a skill's guide names its other files in backticks, by their path in the skill or, for
// another skill's file, with that skill's name in front.
export const MENTIONED_SKILL_FILE =
  /`(?:([a-z0-9-]+)\/)?((?:references|starters|scripts)\/[\w./-]+\.[a-z0-9]+)`/g;

// INVARIANT: a fenced block is example code, where a path such as `scripts/build.sh` is the
// repository's, not the skill's, so its paths are never checked.
export const FENCED_CODE = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[`~]*[ \t]*$/gm;
