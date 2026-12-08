import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/sandboxes/**/*.test.ts"],
    globalSetup: ["tests/sandboxes/setup.ts"],
    setupFiles: ["dotenv/config"],
    testTimeout: 15 * 60_000,
    hookTimeout: 5 * 60_000,
  },
});
