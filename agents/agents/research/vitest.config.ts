import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      E2B_API_KEY: "test-e2b-key",
      OPENAI_API_KEY: "test-openai-key",
      ANTHROPIC_API_KEY: "",
    },
    restoreMocks: true,
    unstubEnvs: true,
  },
});
