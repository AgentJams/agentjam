import { Secret, type SandboxNetworkOpts } from "e2b";
import {
  MAX_SEARCHES,
  SEARCH_HOST,
  SEARCH_KEY_HEADER,
  SEARCH_KEY_SECRET,
} from "./constants.js";
import { searchEntrySchema } from "./types.js";

export const sandboxNetwork = (): SandboxNetworkOpts => ({
  allowOut: ({ rules }) =>
    // WARNING: E2B only applies a host's rules when egress is filtered by domain, which requires
    // denying all IP traffic, so "*" keeps every HTTP and HTTPS host reachable while other ports close.
    ["*", ...rules.keys()],
  denyOut: ({ allTraffic }) => [allTraffic],
  // INVARIANT: the key's value never enters the sandbox. `Secret.fill` only names the secret E2B
  // holds, and the proxy puts its value on requests to `SEARCH_HOST` alone.
  rules: {
    [SEARCH_HOST]: [
      {
        transform: {
          headers: { [SEARCH_KEY_HEADER]: Secret.fill(SEARCH_KEY_SECRET) },
        },
      },
    ],
  },
});

export const pagesNetwork = (): SandboxNetworkOpts => ({
  allowOut: () => ["*"],
  denyOut: ({ allTraffic }) => [allTraffic],
});

export const billedSearches = (log: string) => {
  // WARNING: the sandbox's shell can write to the log, so a line that isn't an entry is skipped.
  const entries = log.split("\n").flatMap((line) => {
    const entry = searchEntrySchema.safeParse(parsedJson(line));

    return entry.success ? [entry.data] : [];
  });

  const failedSearches = new Set(
    entries.filter(({ failed }) => failed).map(({ search }) => search),
  );

  const answered = new Set(
    entries
      .map(({ search }) => search)
      .filter((search) => !failedSearches.has(search)),
  );

  return Math.min(answered.size, MAX_SEARCHES);
};

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
