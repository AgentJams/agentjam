import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_DRAIN_MS } from "../src/constants.js";
import { manageLifecycle } from "../src/services.js";

let drained: PromiseWithResolvers<void>;
let health: Server;

const agent = {
  drain: vi.fn(() => drained.promise),
  close: vi.fn(async () => {}),
};

const checkHealth = async (path = "/health") => {
  const { port } = health.address() as AddressInfo;

  return (await fetch(`http://127.0.0.1:${port}${path}`)).status;
};

beforeEach(async () => {
  vi.stubEnv("HEALTH_PORT", "0");
  vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  drained = Promise.withResolvers<void>();
  health = manageLifecycle(agent);

  await once(health, "listening");
});

afterEach(() => {
  health.close();
  process.removeAllListeners("SIGTERM").removeAllListeners("SIGINT");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("manageLifecycle", () => {
  it("reports the agent healthy once it's running", async () => {
    expect(await checkHealth()).toBe(200);
    expect(await checkHealth("/other")).toBe(404);
  });

  it("reports the agent unhealthy while it drains, then closes it and the health server and exits", async () => {
    process.emit("SIGTERM");

    expect(await checkHealth()).toBe(503);
    expect(agent.drain).toHaveBeenCalledWith({ deadlineMs: SHUTDOWN_DRAIN_MS });
    expect(agent.close).not.toHaveBeenCalled();

    drained.resolve();

    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0));

    expect(agent.close).toHaveBeenCalledOnce();
    expect(health.listening).toBe(false);
  });
});
