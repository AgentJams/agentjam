import { describe, expect, it } from "vitest";
import { runCommand, usage } from "../src/cli.js";
import { AgentJamError, HttpRelay } from "../src/index.js";

describe("the agentjam command", () => {
  it("serves a fresh relay at the host and port it's given", async () => {
    const server = await runCommand([
      "relay",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
    ]);
    const network = new HttpRelay({ url: server.url });

    await expect(network.create("bob", {})).resolves.toMatchObject({
      card: { name: "bob" },
    });

    await server.close();
  });

  it("refuses a subcommand or option it doesn't know", async () => {
    await expect(runCommand([])).rejects.toThrow(new AgentJamError(usage));
    await expect(runCommand(["serve"])).rejects.toThrow(
      new AgentJamError(usage),
    );
    await expect(runCommand(["relay", "--verbose"])).rejects.toThrow(
      new AgentJamError(usage),
    );
  });

  it("refuses a port that isn't a port number", async () => {
    const refusal = new AgentJamError(
      "--port must be a port number from 0 to 65535",
    );

    await expect(runCommand(["relay", "--port", "http"])).rejects.toThrow(
      refusal,
    );
    await expect(runCommand(["relay", "--port", "70000"])).rejects.toThrow(
      refusal,
    );
  });
});
