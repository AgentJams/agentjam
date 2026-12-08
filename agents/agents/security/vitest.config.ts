import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    setupFiles: ["tests/setup.ts"],
    env: {
      OPENAI_API_KEY: "test-openai-key",
      ANTHROPIC_API_KEY: "",
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      GITHUB_REDIRECT_URI: "https://security.example.com/callback",
    },
  },
});
