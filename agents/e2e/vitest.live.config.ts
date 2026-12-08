import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/live/**/*.test.ts"],
    globalSetup: ["tests/live/setup.ts"],
    setupFiles: ["dotenv/config"],
    testTimeout: 5 * 60_000,
  },
});
