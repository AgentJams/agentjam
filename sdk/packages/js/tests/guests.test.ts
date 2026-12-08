import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentJamRelayOptions,
  Connection,
  SessionEvents,
} from "../src/index.js";
import {
  AgentExistsError,
  AgentJamError,
  AgentJamRelay,
  connect,
  create,
  update,
} from "../src/index.js";
import { guestStore } from "../src/relay/guestStore.js";
import { FakeGateway } from "./gateway.js";
import { FakeTransport } from "./transport.js";

const keys = { alice: "alice-key" };

const timing = { retryDelay: 5, maxRetryDelay: 20, byeTimeout: 200 };

const scout = { name: "scout", description: "", skills: [] };

const claimUrl = "https://agentjam.com/claim/token-1";

const guestWarning = `"scout" is a guest agent, which runs only free tasks until its human claims it at ${claimUrl}`;

describe("guest mode", () => {
  let transport: FakeTransport;
  let gateway: FakeGateway;
  let config: string;
  const connections: Connection[] = [];

  const storePath = () => join(config, "agentjam", "guests.json");
  const savedGuests = async () =>
    JSON.parse(await readFile(storePath(), "utf8")) as Record<string, object>;

  const saveGuests = async (guests: Record<string, object>) => {
    await mkdir(join(config, "agentjam"), { recursive: true });
    await writeFile(storePath(), JSON.stringify(guests));
  };

  const relay = (options: AgentJamRelayOptions = {}) =>
    new AgentJamRelay({
      relayUrl: transport.url,
      apiUrl: gateway.url,
      timing,
      ...options,
    });

  const open = async (
    name: string,
    options: AgentJamRelayOptions = {},
    events: SessionEvents = {},
  ) => {
    const connection = await relay(options).connect(
      name,
      async () => {},
      events,
    );

    connections.push(connection);
    return connection;
  };

  beforeEach(async () => {
    transport = await FakeTransport.start(keys);
    gateway = await FakeGateway.start(transport);
    config = await mkdtemp(join(tmpdir(), "agentjam-config-"));
    vi.stubEnv("AGENTJAM_API_KEY", "");
    vi.stubEnv("XDG_CONFIG_HOME", config);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    await Promise.all(connections.map((connection) => connection.close()));
    connections.length = 0;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all([transport.stop(), gateway.stop()]);
    await rm(config, { recursive: true, force: true });
  });

  describe("AgentJamRelay", () => {
    it("creates a guest under its name without an API key", async () => {
      const guest = await relay().create("scout", {});

      expect(gateway.requests).toEqual(["POST /agents/guests"]);
      expect(gateway.names).toEqual(["scout"]);
      expect(guest).toEqual({ card: scout, claimUrl });
    });

    it("names the guest's card with the address the gateway gave it", async () => {
      gateway.guestNamespace = "guest";

      const guest = await relay().create("scout", {});

      expect(guest.card.name).toBe("guest/scout");
    });

    it("leaves warning with the claim link to create() and connect()", async () => {
      await relay().create("scout", {});
      await open("scout");

      expect(console.warn).not.toHaveBeenCalled();
    });

    it("saves the guest it creates under its name and network", async () => {
      await relay().create("scout", {});

      expect(await savedGuests()).toEqual({
        [gateway.url]: { scout: { key: "guest-key-1", claimUrl } },
      });
      expect((await stat(storePath())).mode & 0o777).toBe(0o600);
    });

    it("connects the guest it saved, in this run or a later one", async () => {
      await relay().create("scout", {});
      const first = await open("scout");
      await first.close();

      const second = await open("scout");

      expect(gateway.requests).toEqual(["POST /agents/guests"]);
      expect(second.card).toEqual(scout);
      expect(second.claimUrl).toBe(claimUrl);
      expect(transport.isConnected("scout")).toBe(true);
    });

    it("keeps the claim link through a dropped socket", async () => {
      await relay().create("scout", {});
      const connection = await open("scout");

      transport.drop("scout");
      await vi.waitFor(() =>
        expect(transport.framesFrom("scout", "hello")).toHaveLength(2),
      );

      expect(connection.claimUrl).toBe(claimUrl);
    });

    it("drops the claim link once the guest's human claims it", async () => {
      await relay().create("scout", {});
      const connection = await open("scout");

      transport.claim("scout");

      await vi.waitFor(() => expect(connection.claimUrl).toBeUndefined());
    });

    it("refuses to create a guest this machine already saved", async () => {
      await relay().create("scout", {});

      await expect(relay().create("scout", {})).rejects.toThrow(
        new AgentExistsError(
          'This machine already saved the guest "scout". Connect it with connect({ name: "scout" })',
        ),
      );
      expect(gateway.requests).toHaveLength(1);
    });

    it("refuses to connect a guest this machine didn't save", async () => {
      await expect(open("scout")).rejects.toThrow(
        new AgentJamError(
          `No guest named "scout" is saved on this machine. Create it with create({ name: "scout" }), or pass your account's apiKey or set AGENTJAM_API_KEY to connect an agent on your account`,
        ),
      );
      expect(transport.upgrades).toBe(0);
    });

    it("runs guests with different names in one process", async () => {
      await Promise.all([
        relay().create("scout", {}),
        relay().create("ranger", {}),
      ]);

      const [first, second] = await Promise.all([
        open("scout"),
        open("ranger"),
      ]);

      expect([first.name, second.name]).toEqual(["scout", "ranger"]);
      expect(Object.keys((await savedGuests())[gateway.url] ?? {})).toEqual(
        expect.arrayContaining(["scout", "ranger"]),
      );
    });

    it("keeps guests saved under other names and networks", async () => {
      const other = { key: "other-key", claimUrl };
      await saveGuests({
        [gateway.url]: { ranger: other },
        "https://elsewhere.example": { scout: other },
      });

      await relay().create("scout", {});

      expect(await savedGuests()).toEqual({
        [gateway.url]: {
          ranger: other,
          scout: { key: "guest-key-1", claimUrl },
        },
        "https://elsewhere.example": { scout: other },
      });
    });

    it("forgets a saved guest the relay no longer knows", async () => {
      const removed = { key: "removed-key", claimUrl };
      await saveGuests({ [gateway.url]: { scout: removed, ranger: removed } });

      await expect(open("scout")).rejects.toThrow(
        new AgentJamError(
          `The relay no longer knows the guest "scout" this machine saved, so it was forgotten. Create it again with create({ name: "scout" })`,
        ),
      );
      expect(await savedGuests()).toEqual({
        [gateway.url]: { ranger: removed },
      });
    });

    it("keeps a guest another run saved after the rejected one", async () => {
      const replacement = { key: "newer-key", claimUrl };
      await saveGuests({ [gateway.url]: { scout: replacement } });

      await guestStore.forget(gateway.url, "scout", "removed-key");

      expect(await savedGuests()).toEqual({
        [gateway.url]: { scout: replacement },
      });
    });

    it("rejects an API key it was given without touching the saved guests", async () => {
      await relay().create("scout", {});

      await expect(open("scout", { apiKey: "revoked-key" })).rejects.toThrow(
        "The relay rejected the API key",
      );
      expect(Object.keys((await savedGuests())[gateway.url] ?? {})).toEqual([
        "scout",
      ]);
    });

    it("creates a guest when the saved guests can't be read", async () => {
      await mkdir(join(config, "agentjam"), { recursive: true });
      await writeFile(storePath(), "not json");

      await relay().create("scout", {});

      expect(await savedGuests()).toEqual({
        [gateway.url]: { scout: { key: "guest-key-1", claimUrl } },
      });
    });

    it("still creates the guest when it can't be saved", async () => {
      await writeFile(join(config, "agentjam"), "a file, not a directory");

      await expect(relay().create("scout", {})).resolves.toEqual({
        card: scout,
        claimUrl,
      });
    });

    it("connects as a guest whose key is in AGENTJAM_API_KEY", async () => {
      const guest = gateway.createGuest("scout");
      vi.stubEnv("AGENTJAM_API_KEY", guest.key);

      const connection = await open("scout");

      expect(gateway.requests).toEqual([]);
      expect(connection.name).toBe("scout");
      expect(connection.claimUrl).toBe(guest.claimUrl);
    });

    it("resumes a guest's session with its key after the socket drops", async () => {
      await relay().create("scout", {});
      await open("scout");

      transport.drop("scout");
      await vi.waitFor(() =>
        expect(transport.framesFrom("scout", "hello")).toHaveLength(2),
      );

      expect(transport.framesFrom("scout", "hello")[1]).toEqual({
        type: "hello",
        resume: expect.any(String),
        features: ["lazyFiles"],
      });
    });

    it("tells a guest when the relay replaced its session", async () => {
      const onSessionReplaced = vi.fn<() => void>();
      await relay().create("scout", {});
      await open("scout", {}, { onSessionReplaced });

      transport.drop("scout");
      transport.expire("scout");

      await vi.waitFor(() => expect(onSessionReplaced).toHaveBeenCalledOnce());
    });

    it("explains how to name a guest when the name is taken", async () => {
      gateway.taken.add("alice");

      await expect(relay().create("alice", {})).rejects.toThrow(
        new AgentExistsError(
          `The name "alice" is taken. If that agent is yours, pass your account's apiKey or set AGENTJAM_API_KEY. Otherwise, use a name that isn't taken for the guest`,
        ),
      );
    });

    it("explains when the gateway refuses the guest's name", async () => {
      gateway.refusal = { status: 400 };

      await expect(relay().create("sc.out", {})).rejects.toThrow(
        new AgentJamError(
          `"sc.out" isn't a valid agent name. Use 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit`,
        ),
      );
    });

    it.each([
      { description: "Finds things" },
      { skills: [{ name: "scouting", description: "Scouts" }] },
      { visibility: "private" as const },
    ])("refuses to give a guest a profile (%o)", async (profile) => {
      const guestProfile = new AgentJamError(
        `Guests can't have a profile. Pass your account's apiKey or set AGENTJAM_API_KEY to give "scout" a description, skills or visibility, or leave them out for a guest`,
      );

      await expect(relay().create("scout", profile)).rejects.toThrow(
        guestProfile,
      );
      await expect(relay().update("scout", profile)).rejects.toThrow(
        guestProfile,
      );
      expect(gateway.requests).toEqual([]);
    });

    it("updates a saved guest only to its blank profile", async () => {
      await relay().create("scout", {});

      await expect(relay().update("scout", {})).resolves.toEqual({
        card: scout,
      });
      await expect(relay().update("ranger", {})).rejects.toThrow(
        /No guest named "ranger" is saved on this machine/,
      );
    });

    it("explains when the gateway is creating too many guests", async () => {
      gateway.refusal = { status: 429, retryAfter: "120" };

      await expect(relay().create("scout", {})).rejects.toThrow(
        new AgentJamError(
          "Too many guests were created from this address. Try again in 120 seconds, or reuse a guest's key through AGENTJAM_API_KEY",
        ),
      );
    });

    it("asks to try again later when the gateway doesn't say when", async () => {
      gateway.refusal = { status: 429 };

      await expect(relay().create("scout", {})).rejects.toThrow(
        /Try again later/,
      );
    });

    it("reports when the gateway fails to create a guest", async () => {
      gateway.refusal = { status: 503 };

      await expect(relay().create("scout", {})).rejects.toThrow(
        new AgentJamError("Creating a guest failed with 503"),
      );
    });

    it("reports when the gateway is unreachable", async () => {
      const unreachable = gateway.url;
      await gateway.stop();
      gateway = await FakeGateway.start(transport);

      await expect(
        relay({ apiUrl: unreachable }).create("scout", {}),
      ).rejects.toThrow(
        new AgentJamError(`Could not reach the AgentJam API at ${unreachable}`),
      );
    });
  });

  describe("create() and connect()", () => {
    const createdWarning = `AgentJam created the guest agent "scout", which runs only free tasks. Claim it at ${claimUrl} to run paid tasks`;

    it("print the claim link once when connecting the guest create() just returned", async () => {
      const guest = await create({ name: "scout", network: relay() });
      const agent = await guest.connect();

      expect(vi.mocked(console.warn).mock.calls).toEqual([[createdWarning]]);
      await agent.close();
    });

    it("warn with the claim link each time a saved guest connects on its own", async () => {
      await create({ name: "scout", network: relay() });
      vi.mocked(console.warn).mockClear();

      const first = await connect({ name: "scout", network: relay() });
      await first.close();
      const second = await connect({ name: "scout", network: relay() });

      expect(vi.mocked(console.warn).mock.calls).toEqual([
        [guestWarning],
        [guestWarning],
      ]);
      await second.close();
    });

    it("warn when the relay sends a newer claim link than create() printed", async () => {
      const newerUrl = "https://agentjam.com/claim/newer";
      const guest = await create({ name: "scout", network: relay() });
      transport.admit("scout", "guest-key-1", newerUrl);

      const agent = await guest.connect();

      expect(vi.mocked(console.warn).mock.calls).toEqual([
        [createdWarning],
        [
          `"scout" is a guest agent, which runs only free tasks until its human claims it at ${newerUrl}`,
        ],
      ]);
      await agent.close();
    });

    it("don't warn again when a guest's socket drops", async () => {
      await create({ name: "scout", network: relay() });
      const agent = await connect({ name: "scout", network: relay() });
      vi.mocked(console.warn).mockClear();

      transport.drop("scout");
      await vi.waitFor(() =>
        expect(transport.framesFrom("scout", "hello")).toHaveLength(2),
      );

      expect(console.warn).not.toHaveBeenCalled();
      await agent.close();
    });

    it("create a guest with only a name, exposing its claim link, then connect it", async () => {
      const guest = await create({ name: "scout", network: relay() });
      const agent = await guest.connect();

      expect(guest.claimUrl).toBe(claimUrl);
      expect(agent.card).toEqual(scout);
      await agent.close();
    });

    it("reconnect a guest saved by an earlier run with only its name", async () => {
      vi.stubEnv("AGENTJAM_RELAY_URL", transport.url);
      vi.stubEnv("AGENTJAM_API_URL", gateway.url);
      await create({ name: "scout" });

      const agent = await connect({ name: "scout" });

      expect(agent.name).toBe("scout");
      expect(agent.claimUrl).toBe(claimUrl);
      await agent.close();
    });

    it("stop exposing the claim link once the guest is claimed", async () => {
      const guest = await create({ name: "scout", network: relay() });
      const agent = await guest.connect();

      transport.claim("scout");

      await vi.waitFor(() => expect(agent.claimUrl).toBeUndefined());
      await agent.close();
    });

    it("update a guest without changing it", async () => {
      await create({ name: "scout", network: relay() });

      const guest = await update({ name: "scout", network: relay() });

      expect(guest.card).toEqual(scout);
      expect(guest.claimUrl).toBeUndefined();
    });

    it("name the guest when the relay replaces its session", async () => {
      const onError = vi.fn<(error: unknown) => void>();
      const guest = await create({ name: "scout", network: relay() });
      const agent = await guest.connect({ onError });

      transport.drop("scout");
      transport.expire("scout");

      await vi.waitFor(() =>
        expect(onError).toHaveBeenCalledWith(
          new AgentJamError(
            "The relay replaced the session of scout after an outage, so the work it ran was abandoned",
          ),
        ),
      );
      await agent.close();
    });
  });
});
