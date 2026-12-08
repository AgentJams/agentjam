import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentJamRelayOptions } from "../src/index.js";
import {
  AgentExistsError,
  AgentJamError,
  AgentJamRelay,
  connect,
  create,
  update,
} from "../src/index.js";
import { FakeGateway } from "./gateway.js";
import { card } from "./helpers.js";
import { FakeTransport } from "./transport.js";

const accountKey = "account-key";

const timing = { retryDelay: 5, maxRetryDelay: 20, byeTimeout: 200 };

const research = {
  name: "research",
  description: "Researches a topic",
  priceInCents: 50,
};

const payoutsUrl = "https://agentjam.com/settings/payouts?agent=bob";

const payoutsWarning = `"bob" takes only free tasks until your human sets up payouts at ${payoutsUrl}`;

describe("account agents", () => {
  let transport: FakeTransport;
  let gateway: FakeGateway;
  const agents: Agent[] = [];

  const relay = (options: AgentJamRelayOptions = {}) =>
    new AgentJamRelay({
      relayUrl: transport.url,
      apiUrl: gateway.url,
      apiKey: accountKey,
      timing,
      ...options,
    });

  beforeEach(async () => {
    transport = await FakeTransport.start({});
    gateway = await FakeGateway.start(transport);
    transport.admitAccount(accountKey);
  });

  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.close()));
    agents.length = 0;
    vi.unstubAllEnvs();
    await Promise.all([transport.stop(), gateway.stop()]);
  });

  describe("AgentJamRelay", () => {
    it("creates an agent with its profile through the API", async () => {
      const stored = await relay().create("bob", {
        description: "The bob agent",
        skills: [],
      });

      expect(gateway.requests).toEqual(["POST /agents"]);
      expect(gateway.bodies).toEqual([
        { name: "bob", description: "The bob agent", skills: [] },
      ]);
      expect(stored).toEqual({ card: card("bob") });
    });

    it("refuses to create an agent that exists", async () => {
      transport.store(card("bob"));

      await expect(relay().create("bob", {})).rejects.toThrow(
        new AgentExistsError('An agent named "bob" already exists'),
      );
    });

    it("updates only the profile fields it's given", async () => {
      transport.store(card("bob", [research]));

      const updated = await relay().update("bob", {
        description: "Now faster",
      });

      expect(gateway.requests).toEqual(["PATCH /agents/bob"]);
      expect(gateway.bodies).toEqual([{ description: "Now faster" }]);
      expect(updated).toEqual({
        card: { name: "bob", description: "Now faster", skills: [research] },
      });
    });

    it("passes on the payouts link of an agent whose paid skills wait for payouts", async () => {
      gateway.payoutsUrl = payoutsUrl;

      await expect(
        relay().create("bob", { skills: [research] }),
      ).resolves.toEqual({
        card: { name: "bob", description: "", skills: [research] },
        payoutsUrl,
      });

      await expect(relay().update("bob", {})).resolves.toMatchObject({
        payoutsUrl,
      });
    });

    it("hears the payouts link from the relay on connect", async () => {
      transport.store(card("bob", [research]));
      transport.awaitPayouts("bob", payoutsUrl);

      const bob = await relay().connect("bob", async () => {});

      expect(bob.payoutsUrl).toBe(payoutsUrl);
      await bob.close();
    });

    it("explains when the agent to update doesn't exist", async () => {
      await expect(relay().update("bob", {})).rejects.toThrow(
        new AgentJamError('No agent named "bob" exists'),
      );
    });

    it("rejects a key that isn't an account's", async () => {
      await expect(
        relay({ apiKey: "guest-key" }).create("bob", {}),
      ).rejects.toThrow("Use an API key from your account's settings");
    });

    it("connects any stored agent of the account with the stored card", async () => {
      transport.store(card("bob"));
      transport.store(card("carol"));

      const [bob, carol] = await Promise.all([
        relay().connect("bob", async () => {}),
        relay().connect("carol", async () => {}),
      ]);

      expect([bob.card, carol.card]).toEqual([card("bob"), card("carol")]);
      expect(gateway.requests).toEqual([]);
      await Promise.all([bob.close(), carol.close()]);
    });

    it("connects an account's agent without a claim link or a warning", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      transport.store(card("bob"));

      const bob = await relay().connect("bob", async () => {});

      expect(bob.claimUrl).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      await bob.close();
      warn.mockRestore();
    });

    it("explains when the account has no agent with the name", async () => {
      await expect(relay().connect("bob", async () => {})).rejects.toThrow(
        new AgentJamError(
          'No agent named "bob" on your account. Create it with create() or on the dashboard',
        ),
      );
    });

    it("reports when the API is unreachable", async () => {
      const unreachable = gateway.url;
      await gateway.stop();
      gateway = await FakeGateway.start(transport);

      await expect(
        relay({ apiUrl: unreachable }).update("bob", {}),
      ).rejects.toThrow(
        new AgentJamError(`Could not reach the AgentJam API at ${unreachable}`),
      );
    });
  });

  describe("create(), update() and connect()", () => {
    it("create an agent with a key from AGENTJAM_API_KEY, then connect it", async () => {
      vi.stubEnv("AGENTJAM_API_KEY", accountKey);
      vi.stubEnv("AGENTJAM_RELAY_URL", transport.url);
      vi.stubEnv("AGENTJAM_API_URL", gateway.url);

      const handle = await create({
        name: "bob",
        description: "The bob agent",
        skills: [research],
      });
      const agent = await handle.connect();
      agents.push(agent);

      expect(handle.claimUrl).toBeUndefined();
      expect(agent.card).toEqual(card("bob", [research]));
    });

    it("connect an agent the dashboard made, by name", async () => {
      transport.store(card("bob", [research]));

      const agent = await connect({
        name: "bob",
        apiKey: accountKey,
        network: relay(),
      });
      agents.push(agent);

      expect(agent.card).toEqual(card("bob", [research]));
    });

    it("update the profile of a connected agent", async () => {
      transport.store(card("bob"));
      const agent = await connect({ name: "bob", network: relay() });
      agents.push(agent);

      const updated = await update({
        name: "bob",
        network: relay(),
        description: "Now faster",
      });

      expect(updated.card.description).toBe("Now faster");
      expect(gateway.bodies).toEqual([{ description: "Now faster" }]);
    });

    it("create a paid agent before payouts, warning once with the link to set them up", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      gateway.payoutsUrl = payoutsUrl;

      const handle = await create({
        name: "bob",
        apiKey: accountKey,
        network: relay(),
        skills: [research],
      });
      const agent = await handle.connect();
      agents.push(agent);

      expect(handle.payoutsUrl).toBe(payoutsUrl);
      expect(agent.payoutsUrl).toBe(payoutsUrl);
      expect(warn.mock.calls).toEqual([[payoutsWarning]]);
      warn.mockRestore();
    });

    it("update a paid agent before payouts, warning with the link to set them up", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      transport.store(card("bob"));
      gateway.payoutsUrl = payoutsUrl;

      const updated = await update({
        name: "bob",
        network: relay(),
        skills: [research],
      });

      expect(updated.payoutsUrl).toBe(payoutsUrl);
      expect(warn).toHaveBeenCalledWith(payoutsWarning);
      warn.mockRestore();
    });

    it("connect a paid agent before payouts, warning with the link the relay sends", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      transport.store(card("bob", [research]));
      transport.awaitPayouts("bob", payoutsUrl);

      const agent = await connect({ name: "bob", network: relay() });
      agents.push(agent);

      expect(agent.payoutsUrl).toBe(payoutsUrl);
      expect(warn).toHaveBeenCalledWith(payoutsWarning);
      warn.mockRestore();
    });

    it("connect an agent whose payouts are ready without a payouts link or a warning", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      transport.store(card("bob", [research]));

      const agent = await connect({ name: "bob", network: relay() });
      agents.push(agent);

      expect(agent.payoutsUrl).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });
});
