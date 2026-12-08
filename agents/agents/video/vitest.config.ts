import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "tests/live/**"],
    env: {
      E2B_API_KEY: "test-e2b-key",
      ANTHROPIC_API_KEY: "test-anthropic-key",
      OPENAI_API_KEY: "",
      SPEECH_PROVIDER: "cartesia",
      CARTESIA_API_KEY: "test-cartesia-key",
      ELEVENLABS_API_KEY: "",
    },
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
