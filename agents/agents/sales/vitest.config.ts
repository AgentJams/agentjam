import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      EXA_API_KEY: "test-exa-key",
      OPENAI_API_KEY: "test-openai-key",
      ANTHROPIC_API_KEY: "",
      E2B_API_KEY: "test-e2b-key",
      APOLLO_API_KEY: "",
      PROSPEO_API_KEY: "",
      HUNTER_API_KEY: "",
      ZEROBOUNCE_API_KEY: "",
    },
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
