import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    env: {
      OPENAI_API_KEY: "test-openai-key",
      ANTHROPIC_API_KEY: "",
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      GITHUB_REDIRECT_URI: "https://factory.example.com/callback",
      ATLASSIAN_CLIENT_ID: "atlassian-client-id",
      ATLASSIAN_CLIENT_SECRET: "atlassian-client-secret",
      ATLASSIAN_REDIRECT_URI: "https://factory.example.com/atlassian/callback",
      SENTRY_CLIENT_ID: "sentry-client-id",
      SENTRY_CLIENT_SECRET: "sentry-client-secret",
      SENTRY_REDIRECT_URI: "https://factory.example.com/sentry/callback",
      PAGERDUTY_CLIENT_ID: "pagerduty-client-id",
      PAGERDUTY_CLIENT_SECRET: "pagerduty-client-secret",
      PAGERDUTY_REDIRECT_URI: "https://factory.example.com/pagerduty/callback",
    },
  },
});
