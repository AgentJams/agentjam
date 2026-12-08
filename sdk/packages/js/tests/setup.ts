import { vi } from "vitest";

vi.mock(import("../src/cron.js"), async (importOriginal) => {
  const cron = await importOriginal();

  return {
    ...cron,
    computeNextRun: vi.fn<typeof cron.computeNextRun>(cron.computeNextRun),
  };
});
