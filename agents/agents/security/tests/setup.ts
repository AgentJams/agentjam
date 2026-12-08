import { vi } from "vitest";

// INVARIANT: no test resolves a real name. A test that pins a scope stubs `ScopeCommands.resolve`,
// and one that forgets fails here instead of asking a resolver.
vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => {
    throw new Error(`A test tried to resolve ${host}`);
  },
}));
