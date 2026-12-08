import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Connection, ProfileSkill, Relay, Skill } from "../src/index.js";
import {
  AgentExistsError,
  AgentJamError,
  connect,
  create,
  MemoryRelay,
  oauthConnection,
  skillsWith,
  update,
} from "../src/index.js";
import { launch } from "./helpers.js";

const translate: Skill = {
  name: "translate",
  description: "Translates text",
};

const connectionOf = (provider: string, scopes: string[]) =>
  oauthConnection({
    provider,
    scopes,
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://executor.example/oauth/callback",
    endpoints: {
      authorize: `https://${provider}.example/authorize`,
      token: `https://${provider}.example/token`,
    },
  });

const triage: Skill = {
  name: "triage",
  description: "Triages email",
  triggers: {
    email: {
      description: "A new email",
      config: {},
      onScheduleActive: () => {},
    },
  },
  connections: [connectionOf("gmail", ["read"])],
};

const summarize = {
  name: "summarize",
  description: "Summarizes a document",
  input: z.object({ url: z.url(), maxWords: z.number().int().max(500) }),
} satisfies Skill;

const summarizeSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    url: { type: "string", format: "uri" },
    maxWords: {
      type: "integer",
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: 500,
    },
  },
  required: ["url", "maxWords"],
};

const missingFrom = (part: string) =>
  new AgentJamError(
    `"inbox" has no ${part} on the relay, so this process can't handle it. Add it with update() or on the dashboard, or leave it out of the skills you pass to connect()`,
  );

describe("create()", () => {
  it("stores the agent's profile without connecting it", async () => {
    const network = new MemoryRelay();

    const handle = await create({
      name: "translator",
      network,
      description: "Translates",
      skills: [translate],
    });

    expect(handle.name).toBe("translator");
    expect(handle.card).toEqual({
      name: "translator",
      description: "Translates",
      skills: [translate],
    });
    await expect(
      network.connect("translator", async () => {}),
    ).resolves.toBeDefined();
  });

  it("advertises each skill's triggers and connections without their handlers", async () => {
    const handle = await create({
      name: "inbox",
      network: new MemoryRelay(),
      skills: [triage],
    });

    expect(handle.card.skills).toEqual([
      {
        name: "triage",
        description: "Triages email",
        triggers: [{ name: "email", description: "A new email", config: {} }],
        connections: [{ provider: "gmail", scopes: { default: ["read"] } }],
      },
    ]);
  });

  it("advertises scopes keyed by token as they are", async () => {
    const scopes = { bot: ["chat:write"], user: ["search:read"] };

    const handle = await create({
      name: "inbox",
      network: new MemoryRelay(),
      skills: [
        {
          name: "triage",
          description: "Triages messages",
          connections: [{ provider: "slack", scopes }],
        },
      ],
    });

    expect(handle.card.skills[0]?.connections).toEqual([
      { provider: "slack", scopes },
    ]);
  });

  it("advertises each skill's input schema as JSON Schema", async () => {
    const handle = await create({
      name: "scribe",
      network: new MemoryRelay(),
      skills: [summarize],
    });

    expect(handle.card.skills).toEqual([
      {
        name: "summarize",
        description: "Summarizes a document",
        inputSchema: summarizeSchema,
      },
    ]);
  });

  it("advertises each skill's output schema as JSON Schema", async () => {
    const classify = {
      name: "classify",
      description: "Classifies an email",
      output: z.object({ label: z.enum(["urgent", "later"]) }),
    } satisfies Skill;

    const handle = await create({
      name: "classifier",
      network: new MemoryRelay(),
      skills: [classify],
    });

    expect(handle.card.skills[0]?.outputSchema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { label: { type: "string", enum: ["urgent", "later"] } },
      required: ["label"],
    });
  });

  it("refuses an output schema that can't be written as JSON Schema", async () => {
    const remind = {
      name: "remind",
      description: "Sets a reminder",
      output: z.object({ at: z.date() }),
    } satisfies Skill;

    await expect(
      create({ name: "scribe", network: new MemoryRelay(), skills: [remind] }),
    ).rejects.toThrow(
      new AgentJamError(
        'The output schema of the "remind" skill can\'t be written as JSON Schema: Date cannot be represented in JSON Schema',
      ),
    );
  });

  it("refuses an input schema that can't be written as JSON Schema", async () => {
    const network = new MemoryRelay();
    const schedule = {
      name: "schedule",
      description: "Books a meeting",
      input: z.object({ at: z.date() }),
    } satisfies Skill;

    await expect(
      create({ name: "scribe", network, skills: [schedule] }),
    ).rejects.toThrow(
      new AgentJamError(
        'The input schema of the "schedule" skill can\'t be written as JSON Schema: Date cannot be represented in JSON Schema',
      ),
    );
    await expect(network.connect("scribe", async () => {})).rejects.toThrow(
      AgentJamError,
    );
  });

  it("refuses to replace an agent that exists", async () => {
    const network = new MemoryRelay();
    await create({ name: "translator", network, description: "First" });

    await expect(
      create({ name: "translator", network, description: "Second" }),
    ).rejects.toThrow(
      new AgentExistsError('An agent named "translator" already exists'),
    );
  });

  it("updates only the passed fields of an agent that exists when upserting", async () => {
    const network = new MemoryRelay();
    await create({ name: "translator", network, skills: [translate] });

    const handle = await create({
      name: "translator",
      network,
      description: "Now faster",
      upsert: true,
    });

    expect(handle.card).toEqual({
      name: "translator",
      description: "Now faster",
      skills: [translate],
    });
  });

  it("creates the agent when upserting one that doesn't exist", async () => {
    const handle = await create({
      name: "translator",
      network: new MemoryRelay(),
      upsert: true,
    });

    expect(handle.card).toEqual({
      name: "translator",
      description: "",
      skills: [],
    });
  });

  it("returns a handle that connects with the created skills' handlers", async () => {
    const onScheduleActive =
      vi.fn<NonNullable<Skill["triggers"]>[string]["onScheduleActive"]>();
    const network = new MemoryRelay();
    const handle = await create({
      name: "inbox",
      network,
      skills: [
        {
          name: "triage",
          description: "Triages email",
          triggers: {
            email: { description: "A new email", config: {}, onScheduleActive },
          },
        },
      ],
    });
    const agent = await handle.connect({ onTask: () => "Triaged" });
    const alice = await launch({ name: "alice", network });

    await alice.schedule("inbox", "Triage", {
      skill: "triage",
      trigger: { name: "email", config: {} },
    });

    await vi.waitFor(() => expect(onScheduleActive).toHaveBeenCalledOnce());
    await Promise.all([agent.close(), alice.close()]);
  });

  it("creates and connects an agent from one array of skills with different inputs and contexts", async () => {
    const shout = skillsWith<{ suffix: string }>()({
      name: "shout",
      description: "Shouts text",
      input: z.object({ text: z.string() }),
      perform: (task, { suffix }) => task.input.text.toUpperCase() + suffix,
    });
    const skills: ProfileSkill[] = [translate, shout];
    const network = new MemoryRelay();
    const handle = await create({ name: "echo", network, skills });
    const agent = await handle.connect({
      context: { suffix: "!" },
      onTask: () => "Translated",
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("echo", "Shout", {
      skill: "shout",
      input: { text: "hi" },
    });

    await expect(task.result()).resolves.toMatchObject([{ text: "HI!" }]);

    await Promise.all([agent.close(), alice.close()]);
  });
});

describe("update()", () => {
  it("changes only the passed fields", async () => {
    const network = new MemoryRelay();
    await create({ name: "translator", network, description: "Translates" });

    const handle = await update({
      name: "translator",
      network,
      skills: [translate],
    });

    expect(handle.card).toEqual({
      name: "translator",
      description: "Translates",
      skills: [translate],
    });
  });

  it("refuses an agent that doesn't exist", async () => {
    await expect(
      update({ name: "translator", network: new MemoryRelay() }),
    ).rejects.toThrow(
      new AgentJamError(
        'No agent named "translator" exists. Create it with create()',
      ),
    );
  });

  it("gives connected copies of the agent the new card", async () => {
    const network = new MemoryRelay();
    const agent = await launch({ name: "translator", network });

    await update({ name: "translator", network, description: "Now faster" });

    expect(agent.card.description).toBe("Now faster");
    await agent.close();
  });
});

describe("connect()", () => {
  it("refuses an agent that doesn't exist instead of creating it", async () => {
    const network = new MemoryRelay();

    await expect(connect({ name: "translator", network })).rejects.toThrow(
      new AgentJamError(
        'No agent named "translator" exists. Create it with create()',
      ),
    );
    await expect(network.create("translator", {})).resolves.toBeDefined();
  });

  it("takes its card from the network", async () => {
    const network = new MemoryRelay();
    await create({ name: "translator", network, skills: [translate] });

    const agent = await connect({ name: "translator", network });

    expect(agent.card.skills).toEqual([translate]);
    await agent.close();
  });

  it.each([
    {
      part: 'skill named "summarize"',
      skill: { name: "summarize" },
    },
    {
      part: '"sms" trigger on its "triage" skill',
      skill: {
        name: "triage",
        triggers: { sms: { onScheduleActive: () => {} } },
      },
    },
    {
      part: 'slack connection on its "triage" skill',
      skill: {
        name: "triage",
        connections: [connectionOf("slack", [])],
      },
    },
  ])(
    "refuses handlers for a $part the agent doesn't have",
    async ({ part, skill }) => {
      const network = new MemoryRelay();
      await create({ name: "inbox", network, skills: [triage] });

      await expect(
        connect({ name: "inbox", network, skills: [skill] }),
      ).rejects.toThrow(missingFrom(part));

      await expect(
        connect({ name: "inbox", network }).then((agent) => agent.close()),
      ).resolves.toBeUndefined();
    },
  );

  it("refuses a skill whose output schema differs from the stored one", async () => {
    const network = new MemoryRelay();
    const classify = {
      name: "classify",
      description: "Classifies an email",
      output: z.object({ label: z.string() }),
    } satisfies Skill;
    await create({ name: "classifier", network, skills: [classify] });
    const changed = {
      ...classify,
      output: classify.output.extend({ score: z.number() }),
    };

    await expect(
      connect({ name: "classifier", network, skills: [changed] }),
    ).rejects.toThrow(
      new AgentJamError(
        'The output schema of the "classify" skill differs from the one "classifier" has on the relay, which validates its tasks\' output. Push it with update() or on the dashboard, or leave output out of the skills you pass to connect()',
      ),
    );
  });

  it("refuses a skill whose input schema differs from the stored one", async () => {
    const network = new MemoryRelay();
    await create({ name: "scribe", network, skills: [summarize] });
    const changed = {
      ...summarize,
      input: summarize.input.extend({ tone: z.string() }),
    };

    await expect(
      connect({ name: "scribe", network, skills: [changed] }),
    ).rejects.toThrow(
      new AgentJamError(
        'The input schema of the "summarize" skill differs from the one "scribe" has on the relay, which validates its tasks\' input. Push it with update() or on the dashboard, or leave input out of the skills you pass to connect()',
      ),
    );

    await update({ name: "scribe", network, skills: [changed] });
    const agent = await connect({ name: "scribe", network, skills: [changed] });

    await agent.close();
  });

  it.each([
    { handler: summarize, stored: summarize },
    { handler: { name: "summarize" }, stored: summarize },
  ])(
    "connects a handler whose input schema matches or that leaves it out",
    async ({ handler, stored }) => {
      const network = new MemoryRelay();
      await create({ name: "scribe", network, skills: [stored] });

      const agent = await connect({
        name: "scribe",
        network,
        skills: [handler],
      });

      expect(agent.card.skills[0]?.inputSchema).toEqual(summarizeSchema);
      await agent.close();
    },
  );

  it("handles proposals for stored skills it has no handlers for", async () => {
    const network = new MemoryRelay();
    await create({ name: "translator", network, skills: [translate] });
    const translator = await connect({
      name: "translator",
      network,
      onTask: (task) => `Translated: ${task.text}`,
    });
    const alice = await launch({ name: "alice", network });

    const task = await alice.propose("translator", "Hola", {
      skill: "translate",
    });

    await expect(task.result()).resolves.toMatchObject([
      { type: "text", text: "Translated: Hola" },
    ]);
    await Promise.all([translator.close(), alice.close()]);
  });

  it("goes by the address the relay connected it under and leaves it out of find results", async () => {
    const card = { name: "alice/eager", description: "", skills: [] };
    const peer = { name: "bob/eager", description: "", skills: [] };
    const connection: Connection = {
      name: "alice/eager",
      card,
      send: async () => {},
      find: async () => [card, peer],
      close: async () => {},
    };

    const namespaced: Relay = {
      create: async () => ({ card }),
      update: async () => ({ card }),
      connect: async () => connection,
    };

    const agent = await connect({ name: "eager", network: namespaced });

    expect(agent.name).toBe("alice/eager");
    await expect(agent.find()).resolves.toEqual([peer]);
  });

  it("knows its name before it handles envelopes delivered as it connects", async () => {
    const names: string[] = [];
    const card = { name: "eager", description: "", skills: [] };
    const connection: Connection = {
      name: "eager",
      card,
      send: async () => {},
      find: async () => [],
      close: async () => {},
    };

    const eager: Relay = {
      create: async () => ({ card }),
      update: async () => ({ card }),
      connect: async (_name, receive) => {
        void receive({
          type: "message",
          id: "m",
          from: "bob",
          to: "eager",
          conversationId: "c",
          text: "hi",
          history: [],
        });

        return connection;
      },
    };

    await connect({
      name: "eager",
      network: eager,
      onMessage: (_message, agent) => {
        names.push(agent.name);
        return "hello";
      },
    });

    await vi.waitFor(() => expect(names).toEqual(["eager"]));
  });
});
