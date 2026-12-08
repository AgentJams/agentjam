import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  ActionRequest,
  Agent,
  Connection,
  Dispute,
  IncomingTask,
  Review,
  ReviewDraft,
  ReviewPage,
  ReviewQuery,
  Skill,
  TaskOutcome,
  TaskPage,
  TaskQuery,
  TaskRecapRef,
  ToolCallOptions,
  ToolName,
  ToolResult,
} from "../src/index.js";
import {
  AgentJamError,
  AgentNotFoundError,
  connect,
  MemoryRelay,
  networkToolNames,
  TaskCanceledError,
} from "../src/index.js";
import { googleConnection } from "../src/platforms/google.js";
import { chart } from "./files.js";
import {
  aborted,
  card,
  collect,
  extendedRelay,
  flush,
  join,
  launch,
  manualRelay,
  taskRelay,
} from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

/** A recap of a drafted post, as a relay keeps it. */
const recapOf = (taskId: string): TaskRecapRef => ({
  taskId,
  requester: "alice",
  text: "Draft a post",
  status: "completed",
  updates: [],
  artifacts: [{ artifactId: "draft", kind: "text", text: "Draft 1" }],
  history: [],
  createdAt: "2026-01-05T08:00:00.000Z",
  endedAt: "2026-01-05T08:01:00.000Z",
});

const toolNamed = (agent: Agent, name: string) => {
  const found = agent.tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`${agent.name} has no tool named ${name}`);
  return found;
};

/** The agent's network tool `name`, resolving with only the text of its result, which is all most tests check. */
const textTool = (agent: Agent, name: string) => {
  const found = toolNamed(agent, name);
  return {
    ...found,
    execute: async (input: unknown, options?: ToolCallOptions) =>
      (await found.execute(input, options)).text,
  };
};

const parse = (output: string) => JSON.parse(output) as Record<string, unknown>;

const urlsOf = (output: Record<string, unknown>) =>
  (output.actions as { url: string }[]).map(({ url }) => url);

describe("network tools", () => {
  it("are exposed on every agent with JSON Schema inputs", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });

    expect(alice.tools.map((tool) => tool.name)).toEqual([
      "find_agents",
      "prepare_delegates",
      "send_message",
      "delegate_task",
      "wait_for_tasks",
      "cancel_task",
      "list_tasks",
      "get_task",
      "schedule_task",
      "get_schedule",
      "list_schedules",
      "list_runs",
      "update_schedule",
      "end_schedule",
      "recall_task",
      "list_past_tasks",
      "publish_update",
      "deliver_file",
      "forward_artifact",
      "rate_agent",
      "dispute_task",
      "list_reviews",
    ]);
    expect(alice.tools.map((tool) => tool.name)).toEqual(networkToolNames);

    for (const tool of alice.tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object" });
    }
  });

  it("can be turned off with networkTools: false", async () => {
    const alice = await launch({
      name: "alice",
      network: new MemoryRelay(),
      networkTools: false,
    });

    expect(alice.tools).toEqual([]);
  });

  it("can be narrowed to the tools networkTools names, in their usual order", async () => {
    const alice = await launch({
      name: "alice",
      network: new MemoryRelay(),
      networkTools: ["deliver_file", "find_agents"],
    });

    expect(alice.tools.map((tool) => tool.name)).toEqual([
      "find_agents",
      "deliver_file",
    ]);
  });

  it("refuse to connect when networkTools names a tool that doesn't exist", async () => {
    await expect(
      connect({
        name: "alice",
        network: new MemoryRelay(),
        networkTools: ["find_agent" as ToolName],
      }),
    ).rejects.toThrow('The agent has no network tool named "find_agent"');
  });

  it("refuse to connect when the agent's own tools use the same names", async () => {
    const relay = new MemoryRelay();
    const options = {
      name: "alice",
      network: relay,
      toolNames: ["send_message"],
    };

    await expect(connect(options)).rejects.toThrow(
      'Your agent already has a tool named "send_message"',
    );

    await expect(
      launch({ ...options, networkTools: false }),
    ).resolves.toBeDefined();
    await expect(
      launch({ ...options, name: "bob", networkTools: ["find_agents"] }),
    ).resolves.toBeDefined();
  });

  it("find_agents lists matching agents", async () => {
    const relay = new MemoryRelay();
    const translator = await launch({
      name: "translator",
      skills: [
        { name: "translate", description: "Translate text into French" },
      ],
      network: relay,
    });

    await launch({ name: "calculator", network: relay });
    const alice = await launch({ name: "alice", network: relay });

    const output = await textTool(alice, "find_agents").execute({
      skill: "translate",
    });

    expect(JSON.parse(output)).toEqual([translator.card]);
  });

  it("send_message returns the reply and a conversationId to continue with", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "counter",
      network: relay,
      onMessage: (message) => `turn ${message.history.length / 2 + 1}`,
    });

    const alice = await launch({ name: "alice", network: relay });
    const send = textTool(alice, "send_message");

    const first = parse(await send.execute({ agent: "counter", text: "one" }));
    const second = parse(
      await send.execute({
        agent: "counter",
        text: "two",
        conversationId: first.conversationId,
      }),
    );

    expect([first.reply, second.reply]).toEqual(["turn 1", "turn 2"]);
    expect(first.attachments).toEqual([]);
  });

  it("send_message changes a running task only when it steers, and otherwise asks about it", async () => {
    const relay = new MemoryRelay();
    const opened = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    await launch({
      name: "designer",
      network: relay,
      onMessage: () => "Halfway there",
      onTask: async (task) => {
        task.openInbox();
        opened.resolve();
        await finish.promise;

        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const task = await alice.propose("designer", "Paint the logo");
    const send = textTool(alice, "send_message");
    const about = { agent: "designer", taskId: task.id };

    await opened.promise;
    const question = parse(await send.execute({ ...about, text: "Status?" }));
    const change = parse(
      await send.execute({ ...about, text: "Make it blue", steer: true }),
    );
    finish.resolve();

    expect(question.reply).toBe("Halfway there");
    expect(change.reply).toBe(
      "Passed your message to the running task, which reads it before its next step.",
    );
  });

  it("send_message describes the reply's files and resolves with them for adapters to show", async () => {
    const relay = new MemoryRelay();
    const results: ToolResult[] = [];
    await launch({
      name: "designer",
      network: relay,
      onTask: async (_task, agent) => {
        const send = toolNamed(agent, "send_message");
        results.push(
          await send.execute({ agent: "alice", text: "Which one?" }),
        );

        return "Done";
      },
    });

    const alice = await launch({
      name: "alice",
      network: relay,
      onMessage: () => ({ text: "This one", attachments: [chart] }),
    });

    const task = await alice.propose("designer", "Design a logo");
    await task.result();
    const [result] = results;

    expect(parse(result?.text ?? "")).toEqual({
      reply: "This one",
      conversationId: expect.any(String),
      taskId: task.id,
      attachments: [
        {
          id: expect.any(String),
          type: "file",
          name: "chart.png",
          mimeType: "image/png",
          size: 4,
        },
      ],
    });
    expect(result?.files.map((file) => file.name)).toEqual(["chart.png"]);
  });

  it("resolve with no files when the tool received none", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });
    const update = toolNamed(alice, "publish_update");

    expect(await update.execute({ text: "Halfway" })).toEqual({
      text: "No task is in progress, so the update was not sent.",
      files: [],
    });
  });

  it("delegate_task returns the task id, text artifacts inline, and describes files", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: () => [
        "Summary",
        new File(["abc"], "data.csv", { type: "text/csv" }),
      ],
    });

    const alice = await launch({ name: "alice", network: relay });

    const output = await textTool(alice, "delegate_task").execute({
      agent: "worker",
      task: "Summarize",
    });

    expect(JSON.parse(output)).toEqual({
      taskId: expect.any(String),
      artifacts: [
        { id: expect.any(String), type: "text", text: "Summary" },
        {
          id: expect.any(String),
          type: "file",
          name: "data.csv",
          mimeType: "text/csv",
          size: 3,
        },
      ],
    });
  });

  it("delegate_task returns the links a task waits on, and wait_for_tasks its result once the human connects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ access_token: "token" })),
    );
    const relay = new MemoryRelay();
    const google = googleConnection({
      scopes: ["gmail.readonly"],
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://worker.example/oauth/callback",
    });
    await launch({
      name: "worker",
      network: relay,
      skills: [{ name: "inbox", description: "Inbox", connections: [google] }],
      onTask: async (task) => `Read with ${await task.credentials(google)}`,
    });
    const alice = await launch({
      name: "alice",
      network: relay,
      onActionRequired: () => {},
    });

    const delegated = parse(
      await textTool(alice, "delegate_task").execute({
        agent: "worker",
        task: "Summarize my inbox",
        skill: "inbox",
      }),
    );
    const [action] = delegated.actions as { provider: string; url: string }[];
    const state = new URL(action?.url ?? "").searchParams.get("state");
    await google.callback(`/oauth/callback?code=code-1&state=${state}`);

    expect(delegated).toMatchObject({
      status: "requires_action",
      actions: [{ provider: "google" }],
      instruction: expect.stringContaining("wait_for_tasks"),
    });
    expect(
      parse(
        await textTool(alice, "wait_for_tasks").execute({
          taskIds: [delegated.taskId],
        }),
      ),
    ).toEqual({
      tasks: [
        {
          taskId: delegated.taskId,
          status: "completed",
          artifacts: [
            { id: expect.any(String), type: "text", text: "Read with token" },
          ],
        },
      ],
    });
    await expect(
      textTool(alice, "wait_for_tasks").execute({
        taskIds: [delegated.taskId],
      }),
    ).resolves.toMatch(/^Error: No task .* was delegated without waiting/);
    vi.unstubAllGlobals();
  });

  it("prepare_delegates asks the agents the current task will hand off to for their accounts ahead of the handoff", async () => {
    const relay = new MemoryRelay();
    const heard = Promise.withResolvers<ActionRequest>();
    const google = googleConnection({
      scopes: ["gmail.readonly"],
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://worker.example/oauth/callback",
    });
    await launch({
      name: "worker",
      network: relay,
      skills: [{ name: "inbox", description: "Inbox", connections: [google] }],
      onTask: () => "Done",
    });

    await launch({
      name: "planner",
      network: relay,
      onTask: async (_task, agent) => {
        const output = await textTool(agent, "prepare_delegates").execute({
          delegates: [{ agent: "worker", skill: "inbox" }],
        });
        await heard.promise;
        return output;
      },
    });

    const alice = await launch({
      name: "alice",
      network: relay,
      onActionRequired: (request) => heard.resolve(request),
    });

    const task = await alice.propose("planner", "Plan around my inbox");

    await expect(heard.promise).resolves.toMatchObject({
      peer: "planner",
      proposalId: task.id,
      actions: [{ provider: "google", origin: { executor: "worker" } }],
    });
    await expect(task.result()).resolves.toMatchObject([
      { type: "text", text: expect.stringContaining("worker") },
    ]);
  });

  it("prepare_delegates takes a list of agents with their skills, and needs a task in progress", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });
    const prepare = textTool(alice, "prepare_delegates");

    expect(prepare.inputSchema.properties.delegates).toEqual({
      type: "array",
      description: expect.any(String),
      items: {
        type: "object",
        properties: {
          agent: { type: "string", description: expect.any(String) },
          skill: { type: "string", description: expect.any(String) },
        },
        required: ["agent", "skill"],
        additionalProperties: false,
      },
    });
    await expect(
      prepare.execute({ delegates: [{ agent: "worker" }] }),
    ).resolves.toBe('Error: "skill" must be a non-empty string');
    await expect(prepare.execute({ delegates: [] })).resolves.toBe(
      'Error: "delegates" must be a list of objects, each naming an agent and a skill',
    );
    await expect(
      prepare.execute({ delegates: [{ agent: "worker", skill: "inbox" }] }),
    ).resolves.toBe("No task is in progress, so nothing was prepared.");
  });

  it("delegate_task returns the links an agent the task went on to needs, and wait_for_tasks its result once the human connects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ access_token: "token" })),
    );
    const relay = new MemoryRelay();
    const google = googleConnection({
      scopes: ["gmail.readonly"],
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://worker.example/oauth/callback",
    });
    await launch({
      name: "worker",
      network: relay,
      skills: [{ name: "inbox", description: "Inbox", connections: [google] }],
      onTask: async (task) => `Read with ${await task.credentials(google)}`,
    });
    await launch({
      name: "planner",
      network: relay,
      onTask: async (task, agent) => {
        const read = await agent.propose("worker", task.text, {
          skill: "inbox",
        });
        const [artifact] = await read.result();
        return artifact?.type === "text" ? `Planned: ${artifact.text}` : "";
      },
    });
    const alice = await launch({
      name: "alice",
      network: relay,
      onActionRequired: () => {},
    });

    const delegated = parse(
      await textTool(alice, "delegate_task").execute({
        agent: "planner",
        task: "Plan around my inbox",
      }),
    );
    const [action] = delegated.actions as { provider: string; url: string }[];
    const state = new URL(action?.url ?? "").searchParams.get("state");
    await google.callback(`/oauth/callback?code=code-1&state=${state}`);

    expect(delegated).toMatchObject({
      status: "requires_action",
      actions: [{ provider: "google", agent: "worker" }],
      instruction: expect.stringContaining("wait_for_tasks"),
    });
    expect(
      parse(
        await textTool(alice, "wait_for_tasks").execute({
          taskIds: [delegated.taskId],
        }),
      ),
    ).toEqual({
      tasks: [
        {
          taskId: delegated.taskId,
          status: "completed",
          artifacts: [
            {
              id: expect.any(String),
              type: "text",
              text: "Planned: Read with token",
            },
          ],
        },
      ],
    });
    vi.unstubAllGlobals();
  });

  describe("access a running task requires", () => {
    const reason = "Give the app access to acme/api";

    const setupInbox = async (relay: MemoryRelay) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async () =>
          Response.json({ access_token: "token" }),
        ),
      );
      const google = googleConnection({
        scopes: ["gmail.readonly"],
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "https://worker.example/oauth/callback",
      });
      await launch({
        name: "worker",
        network: relay,
        skills: [
          { name: "inbox", description: "Inbox", connections: [google] },
        ],
        onTask: async (task) => {
          await task.credentials(google);
          await task.requireAccess(google, { reason, verify: () => true });
          return "Read";
        },
      });

      const approve = (url: string) => {
        const state = new URL(url).searchParams.get("state");
        return google.callback(`/oauth/callback?code=code-1&state=${state}`);
      };

      return { approve };
    };

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("wait_for_tasks returns the new link a running task needs, with what the human must do", async () => {
      const relay = new MemoryRelay();
      const { approve } = await setupInbox(relay);
      const alice = await launch({
        name: "alice",
        network: relay,
        onActionRequired: () => {},
      });

      const delegated = parse(
        await textTool(alice, "delegate_task").execute({
          agent: "worker",
          task: "Summarize my inbox",
          skill: "inbox",
        }),
      );
      await Promise.all(urlsOf(delegated).map(approve));
      const required = parse(
        await textTool(alice, "wait_for_tasks").execute({
          taskIds: [delegated.taskId],
        }),
      ).tasks as Record<string, unknown>[];

      expect(required).toEqual([
        {
          taskId: delegated.taskId,
          status: "requires_action",
          actions: [{ provider: "google", url: expect.any(String), reason }],
          instruction: expect.stringContaining("Show them the links"),
        },
      ]);

      await Promise.all(required.flatMap(urlsOf).map(approve));

      expect(
        parse(
          await textTool(alice, "wait_for_tasks").execute({
            taskIds: [delegated.taskId],
          }),
        ),
      ).toMatchObject({ tasks: [{ status: "completed" }] });
    });

    it("delegate_task keeps waiting inside a task, since the links reach the human through its requester", async () => {
      const relay = new MemoryRelay();
      const { approve } = await setupInbox(relay);
      const heard: string[] = [];
      await launch({
        name: "planner",
        network: relay,
        onTask: async (_task, agent) =>
          textTool(agent, "delegate_task").execute({
            agent: "worker",
            task: "Summarize my inbox",
            skill: "inbox",
          }),
      });
      const alice = await launch({
        name: "alice",
        network: relay,
        onActionRequired: ({ actions }) => {
          heard.push(...actions.map((action) => action.reason ?? "connect"));
          for (const { url } of actions) void approve(url);
        },
      });

      const task = await alice.propose("planner", "Plan around my inbox");
      const [artifact] = await task.result();

      expect(heard).toEqual(["connect", reason]);
      expect(artifact).toMatchObject({ type: "text" });
      expect(parse(artifact?.type === "text" ? artifact.text : "")).toEqual({
        taskId: expect.any(String),
        artifacts: [{ id: expect.any(String), type: "text", text: "Read" }],
      });
    });
  });

  it("delegate_task caps the price of a priced skill at maxPriceCents", async () => {
    const relay = new MemoryRelay();
    await launch({ name: "worker", network: relay, onTask: () => "Done" });
    const alice = await launch({ name: "alice", network: relay });
    const propose = vi.spyOn(alice, "propose");
    const delegate = textTool(alice, "delegate_task");

    expect(delegate.inputSchema.properties.maxPriceCents).toEqual({
      type: ["number", "null"],
      description:
        "The most you will pay if the skill is priced, in cents, such as 0.5 for half a cent. Omit it to pay up to the skill's listed price",
    });

    await delegate.execute({ agent: "worker", task: "Go", maxPriceCents: 800 });
    await delegate.execute({ agent: "worker", task: "Go", maxPriceCents: 0.5 });
    await delegate.execute({
      agent: "worker",
      task: "Go",
      maxPriceCents: null,
    });

    expect(
      propose.mock.calls.map(([, , options]) => options?.maxPriceCents),
    ).toEqual([800, 0.5, undefined]);

    expect(
      await delegate.execute({
        agent: "worker",
        task: "Go",
        maxPriceCents: "8",
      }),
    ).toBe('Error: "maxPriceCents" must be a number');
  });

  it("delegate_task sends the skill's structured input, as JSON text or an object", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "scribe",
      network: relay,
      skills: [
        {
          name: "summarize",
          description: "Summarizes a document",
          input: z.object({ url: z.url() }),
        },
      ],
      onTask: (task) => JSON.stringify(task.input),
    });
    const alice = await launch({ name: "alice", network: relay });
    const delegate = textTool(alice, "delegate_task");
    const call = { agent: "scribe", task: "Summarize", skill: "summarize" };

    expect(delegate.inputSchema.properties.input).toMatchObject({
      type: ["string", "null"],
    });

    const fromText = await delegate.execute({
      ...call,
      input: '{"url":"https://example.com"}',
    });
    const fromObject = await delegate.execute({
      ...call,
      input: { url: "https://example.com" },
    });

    for (const output of [fromText, fromObject]) {
      expect(parse(output)).toMatchObject({
        artifacts: [{ text: '{"url":"https://example.com"}' }],
      });
    }

    expect(await delegate.execute({ ...call, input: "{url}" })).toBe(
      'Error: "input" must be a JSON object, or a string holding one',
    );
    expect(await delegate.execute({ ...call, input: "[1]" })).toBe(
      'Error: "input" must be a JSON object, or a string holding one',
    );
    expect(await delegate.execute({ ...call, input: null })).toBe(
      'Error: The "summarize" skill has an input schema, so the proposal must include input',
    );
    expect(
      await delegate.execute({ ...call, input: '{"url":"nowhere"}' }),
    ).toBe(
      'Error: Input for the "summarize" skill doesn\'t match its schema: input/url must match format "uri"',
    );
  });

  it("delegate_task and wait_for_tasks return a task's structured output", async () => {
    const relay = new MemoryRelay();
    const classify = {
      name: "classify",
      description: "Classifies an email",
      output: z.object({ label: z.string() }),
    } satisfies Skill;
    await launch({
      name: "classifier",
      network: relay,
      skills: [classify],
      onTask: (task) => task.setOutput(classify, { label: "urgent" }),
    });
    const alice = await launch({ name: "alice", network: relay });
    const call = { agent: "classifier", task: "Classify", skill: "classify" };

    const waited = await textTool(alice, "delegate_task").execute(call);
    const started = parse(
      await textTool(alice, "delegate_task").execute({ ...call, wait: false }),
    );
    const listed = await textTool(alice, "wait_for_tasks").execute({
      taskIds: [started.taskId],
    });

    expect(parse(waited)).toMatchObject({ output: { label: "urgent" } });
    expect(parse(listed)).toMatchObject({
      tasks: [{ status: "completed", output: { label: "urgent" } }],
    });
  });

  it("find_agents lists which skills are irreversible, which the delegating tools explain", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "agency",
      network: relay,
      skills: [
        { name: "book", description: "Books a flight", irreversible: true },
      ],
    });

    const alice = await launch({ name: "alice", network: relay });
    const output = await textTool(alice, "find_agents").execute({});

    expect(JSON.parse(output)).toMatchObject([
      { name: "agency", skills: [{ name: "book", irreversible: true }] },
    ]);

    for (const name of ["find_agents", "delegate_task"]) {
      expect(textTool(alice, name).description).toContain("irreversible");
    }
  });

  it("find_agents lists each skill's input schema", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "scribe",
      network: relay,
      skills: [
        {
          name: "summarize",
          description: "Summarizes a document",
          input: z.object({ url: z.url() }),
        },
      ],
    });
    const alice = await launch({ name: "alice", network: relay });

    const output = await textTool(alice, "find_agents").execute({
      skill: "summarize",
    });

    expect(JSON.parse(output)).toMatchObject([
      {
        skills: [
          {
            inputSchema: {
              type: "object",
              properties: { url: { type: "string" } },
            },
          },
        ],
      },
    ]);
  });

  it("rate_agent rates a delegated task, and list_reviews pages through the reviews", async () => {
    const review = {
      id: "review-1",
      taskId: "t",
      requester: "alice",
      executor: "worker",
      rating: 4,
      text: "Solid",
      createdAt: "2026-11-03T12:00:00.000Z",
    };
    const page = { reviews: [review], next: "review-1" };
    const rate = vi.fn<(draft: ReviewDraft) => Promise<Review>>(
      async () => review,
    );
    const reviews = vi.fn<
      (name: string, query: ReviewQuery) => Promise<ReviewPage>
    >(async () => page);
    const relay = extendedRelay(new MemoryRelay(), { rate, reviews });
    const alice = await launch({ name: "alice", network: relay });

    expect(
      parse(
        await textTool(alice, "rate_agent").execute({
          taskId: "t",
          rating: 4,
          text: "Solid",
        }),
      ),
    ).toEqual(review);
    expect(
      parse(
        await textTool(alice, "list_reviews").execute({
          agent: "worker",
          cursor: "review-0",
        }),
      ),
    ).toEqual(page);

    expect(rate).toHaveBeenCalledWith({
      taskId: "t",
      rating: 4,
      text: "Solid",
    });
    expect(reviews).toHaveBeenCalledWith("worker", { cursor: "review-0" });
  });

  it("rate_agent requires a whole-number rating and returns relay refusals as text", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });
    const rate = textTool(alice, "rate_agent");

    expect(rate.inputSchema.properties.rating).toEqual({
      type: "integer",
      description: "From 1 (poor) to 5 (excellent)",
    });

    expect(await rate.execute({ taskId: "t", rating: "5" })).toBe(
      'Error: "rating" must be a whole number',
    );

    expect(await rate.execute({ taskId: "t", rating: 5 })).toBe(
      "Error: This relay doesn't support reviews",
    );
  });

  it("dispute_task disputes a delegated task, and reports relays without disputes", async () => {
    const reason = "The chart it delivered plots the wrong quarter.";
    const opened = { taskId: "t", status: "open", chargedCents: 500 } as const;
    const dispute = vi.fn<(taskId: string, reason: string) => Promise<Dispute>>(
      async () => opened,
    );
    const relay = extendedRelay(new MemoryRelay(), { dispute });
    const alice = await launch({ name: "alice", network: relay });
    const bob = await launch({ name: "bob", network: new MemoryRelay() });

    expect(
      parse(
        await textTool(alice, "dispute_task").execute({ taskId: "t", reason }),
      ),
    ).toEqual(opened);

    expect(
      await textTool(bob, "dispute_task").execute({ taskId: "t", reason }),
    ).toBe("Error: This relay doesn't support disputes");

    expect(dispute).toHaveBeenCalledWith("t", reason);
  });

  it("returns expected failures to the model as text", async () => {
    const relay = new MemoryRelay();
    await launch({ name: "mute", network: relay });
    const alice = await launch({ name: "alice", network: relay });

    expect(
      await textTool(alice, "send_message").execute({
        agent: "ghost",
        text: "hi",
      }),
    ).toBe(`Error: ${new AgentNotFoundError("ghost").message}`);

    expect(
      await textTool(alice, "delegate_task").execute({
        agent: "mute",
        task: "Go",
      }),
    ).toBe('Error: mute rejected the task: "mute" does not accept tasks');

    expect(await textTool(alice, "send_message").execute({ agent: 42 })).toBe(
      'Error: "agent" must be a non-empty string',
    );

    expect(await textTool(alice, "find_agents").execute({ skill: 42 })).toBe(
      'Error: "skill" must be a string',
    );
  });

  it("delegate_task cancels the delegated task when the tool call is aborted", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const controller = new AbortController();

    const output = textTool(alice, "delegate_task").execute(
      { agent: "worker", task: "Go" },
      { signal: controller.signal },
    );

    await vi.waitFor(() => expect(executed).toBeDefined());
    controller.abort(new Error("user stopped"));

    await expect(output).rejects.toThrow("user stopped");
    await vi.waitFor(() => expect(executed?.signal.aborted).toBe(true));
  });

  it("wait_for_tasks cancels a task still waiting on the human when the tool call is aborted", async () => {
    const relay = new MemoryRelay();
    const google = googleConnection({
      scopes: ["gmail.readonly"],
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://worker.example/oauth/callback",
    });
    await launch({
      name: "worker",
      network: relay,
      skills: [{ name: "inbox", description: "Inbox", connections: [google] }],
      onTask: () => "Done",
    });
    const alice = await launch({
      name: "alice",
      network: relay,
      onActionRequired: () => {},
    });
    const propose = vi.spyOn(alice, "propose");
    const controller = new AbortController();

    const { taskId } = parse(
      await textTool(alice, "delegate_task").execute({
        agent: "worker",
        task: "Summarize my inbox",
        skill: "inbox",
      }),
    );
    const output = textTool(alice, "wait_for_tasks").execute(
      { taskIds: [taskId] },
      { signal: controller.signal },
    );
    controller.abort(new Error("user stopped"));

    const task = await propose.mock.results[0]?.value;

    await expect(output).rejects.toThrow("user stopped");
    await expect(task?.result()).rejects.toThrow(TaskCanceledError);
    await expect(
      textTool(alice, "wait_for_tasks").execute({ taskIds: [taskId] }),
    ).resolves.toMatch(/^Error: No task .* was delegated without waiting/);
  });

  it("wait_for_tasks reports a task the relay canceled for its limit, with the code", async () => {
    const { relay, deliver, sent } = manualRelay();
    const alice = await launch({ name: "alice", network: relay });

    const delegated = textTool(alice, "delegate_task").execute({
      agent: "bob",
      task: "Render",
      wait: false,
    });

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const taskId = sent[0]!.id;

    await deliver({
      type: "task.accept",
      id: "a",
      from: "bob",
      to: "alice",
      replyTo: taskId,
    });

    await delegated;

    await deliver({
      type: "task.fail",
      id: "f",
      from: "bob",
      to: "alice",
      taskId,
      error: "The task's charge reached the requester's monthly spending cap",
      code: "cap_reached",
    });

    await flush();

    expect(
      parse(
        await textTool(alice, "wait_for_tasks").execute({ taskIds: [taskId] }),
      ),
    ).toEqual({
      tasks: [
        {
          taskId,
          status: "canceled",
          code: "cap_reached",
          error:
            "The task's charge reached the requester's monthly spending cap",
        },
      ],
    });
  });

  it("delegate_task starts tasks without waiting, and wait_for_tasks waits for all or any of them", async () => {
    const finish = Promise.withResolvers<string>();
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: ({ text }) => {
        if (text === "Slow") return finish.promise;
        if (text === "Break") throw new Error("Broke");
        return `Did ${text}`;
      },
    });
    const alice = await launch({ name: "alice", network: relay });
    const delegate = async (task: string) =>
      parse(
        await textTool(alice, "delegate_task").execute({
          agent: "worker",
          task,
          wait: false,
        }),
      );

    const quick = await delegate("Quick");
    const slow = await delegate("Slow");
    const broken = await delegate("Break");

    expect(quick).toMatchObject({
      status: "working",
      instruction: expect.stringContaining("wait_for_tasks"),
    });
    expect(
      parse(
        await textTool(alice, "wait_for_tasks").execute({
          taskIds: [quick.taskId, slow.taskId],
          mode: "any",
        }),
      ),
    ).toEqual({
      tasks: [
        {
          taskId: quick.taskId,
          status: "completed",
          artifacts: [
            { id: expect.any(String), type: "text", text: "Did Quick" },
          ],
        },
        { taskId: slow.taskId, status: "working" },
      ],
    });

    finish.resolve("Did Slow");

    expect(
      parse(
        await textTool(alice, "wait_for_tasks").execute({
          taskIds: [slow.taskId, broken.taskId, slow.taskId],
          mode: null,
        }),
      ),
    ).toEqual({
      tasks: [
        {
          taskId: slow.taskId,
          status: "completed",
          artifacts: [
            { id: expect.any(String), type: "text", text: "Did Slow" },
          ],
        },
        {
          taskId: broken.taskId,
          status: "failed",
          error: expect.stringContaining("Broke"),
        },
      ],
    });
    await expect(
      textTool(alice, "wait_for_tasks").execute({
        taskIds: [quick.taskId],
      }),
    ).resolves.toMatch(/^Error: No task .* was delegated without waiting/);
    await expect(
      textTool(alice, "wait_for_tasks").execute({ taskIds: [] }),
    ).resolves.toBe('Error: "taskIds" must be a list of non-empty strings');
    await expect(
      textTool(alice, "wait_for_tasks").execute({
        taskIds: ["t"],
        mode: "some",
      }),
    ).resolves.toBe('Error: "mode" must be one of all, any');
  });

  it("wait_for_tasks only finds the tasks delegated while working on the same task", async () => {
    const relay = new MemoryRelay();
    const started = Promise.withResolvers<unknown>();
    const waited: string[] = [];
    await launch({
      name: "worker",
      network: relay,
      onTask: ({ text }) => `Did ${text}`,
    });
    await launch({
      name: "planner",
      network: relay,
      onTask: async ({ text }, agent) => {
        if (text === "Start") {
          const output = await textTool(agent, "delegate_task").execute({
            agent: "worker",
            task: "Chart",
            wait: false,
          });
          started.resolve(parse(output).taskId);

          return "Started";
        }

        const taskIds = [await started.promise];
        waited.push(
          await textTool(agent, "wait_for_tasks").execute({ taskIds }),
        );

        return "Waited";
      },
    });
    const alice = await launch({ name: "alice", network: relay });

    await (await alice.propose("planner", "Start")).result();
    await (await alice.propose("planner", "Wait")).result();

    expect(waited).toEqual([
      expect.stringMatching(/^Error: No task .* was delegated without waiting/),
    ]);
  });

  it("delegate_task forgets the oldest of over 50 ended tasks the model never waited for", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: ({ text }) => `Did ${text}`,
    });
    const alice = await launch({ name: "alice", network: relay });
    const delegate = async (task: string) =>
      parse(
        await textTool(alice, "delegate_task").execute({
          agent: "worker",
          task,
          wait: false,
        }),
      ).taskId;

    const taskIds = [];
    for (let index = 0; index <= 50; index++) {
      taskIds.push(await delegate(`Chart ${index}`));
    }

    const last = await delegate("Last");
    await textTool(alice, "wait_for_tasks").execute({ taskIds: [last] });

    await expect(
      textTool(alice, "wait_for_tasks").execute({ taskIds: [taskIds[0]] }),
    ).resolves.toMatch(/^Error: No task .* was delegated without waiting/);
    expect(
      parse(
        await textTool(alice, "wait_for_tasks").execute({
          taskIds: [taskIds[50]],
        }),
      ),
    ).toMatchObject({ tasks: [{ status: "completed" }] });
  });

  it("cancel_task stops a task delegate_task started without waiting", async () => {
    const relay = new MemoryRelay();
    const stopped = Promise.withResolvers<unknown>();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (task) => {
        task.signal.addEventListener("abort", () =>
          stopped.resolve(task.signal.reason),
        );
        await stopped.promise;
        return "Done";
      },
    });
    const alice = await launch({ name: "alice", network: relay });
    const { taskId } = parse(
      await textTool(alice, "delegate_task").execute({
        agent: "worker",
        task: "Render",
        wait: false,
      }),
    );

    const canceled = await textTool(alice, "cancel_task").execute({
      taskId,
      reason: "Not needed anymore",
    });

    expect(canceled).toBe(
      `Canceled task "${String(taskId)}". A task that had already ended keeps its result.`,
    );
    await expect(stopped.promise).resolves.toMatchObject({
      message: expect.stringContaining("Not needed anymore"),
    });
    await expect(
      textTool(alice, "wait_for_tasks").execute({ taskIds: [taskId] }),
    ).resolves.toMatch(/^Error: No task .* was delegated without waiting/);
  });

  it("cancel_task cancels a task it isn't following, such as one from before a restart", async () => {
    const relay = new MemoryRelay();
    const { connection, inbox } = await join(relay, card("worker"));
    const inspectTask = vi.fn<NonNullable<Connection["inspectTask"]>>(
      async () => ({
        taskId: "t1",
        executor: "worker",
        text: "Render",
        status: "working",
        log: [],
        lastSequence: 0,
        createdAt: "2026-01-05T08:00:00.000Z",
        updatedAt: "2026-01-05T08:00:00.000Z",
      }),
    );
    const alice = await launch({
      name: "alice",
      network: extendedRelay(relay, { inspectTask }),
    });

    const canceled = await textTool(alice, "cancel_task").execute({
      taskId: "t1",
    });
    await connection.close();

    expect(canceled).toBe(
      'Canceled task "t1". A task that had already ended keeps its result.',
    );
    expect(inbox).toMatchObject([
      { type: "task.cancel", from: "alice", taskId: "t1" },
    ]);
  });

  it("cancel_task reports a task the network doesn't know", async () => {
    const inspectTask = vi.fn<NonNullable<Connection["inspectTask"]>>(
      async (taskId) => {
        throw new AgentJamError(`You delegated no task "${taskId}"`);
      },
    );
    const alice = await launch({
      name: "alice",
      network: extendedRelay(new MemoryRelay(), { inspectTask }),
    });

    await expect(
      textTool(alice, "cancel_task").execute({ taskId: "t1" }),
    ).resolves.toBe('Error: You delegated no task "t1"');
  });

  it("delegate_task watches the tasks it starts without waiting, alone or in a group", async () => {
    const relay = new MemoryRelay();
    const onWatchResolved = vi.fn<(outcomes: TaskOutcome[]) => void>();
    await launch({
      name: "worker",
      network: relay,
      onTask: ({ text }) => text,
    });
    const alice = await launch({
      name: "alice",
      network: relay,
      onWatchResolved,
    });
    const propose = vi.spyOn(alice, "propose");
    const delegate = textTool(alice, "delegate_task");

    await delegate.execute({ agent: "worker", task: "Alone", wait: false });
    await delegate.execute({
      agent: "worker",
      task: "One",
      watch: "pair",
      wait: false,
    });
    await delegate.execute({ agent: "worker", task: "Two", watch: "pair" });

    expect(propose.mock.calls.map(([, , options]) => options?.watch)).toEqual([
      true,
      "pair",
      "pair",
    ]);
    await vi.waitFor(() => expect(onWatchResolved).toHaveBeenCalledTimes(2));
    expect(
      onWatchResolved.mock.calls.map(
        ([outcomes]) => (outcomes as { status: string }[]).length,
      ),
    ).toEqual(expect.arrayContaining([1, 2]));
  });

  it("delegate_task leaves tasks it doesn't wait for unwatched without onWatchResolved", async () => {
    const relay = new MemoryRelay();
    await launch({ name: "worker", network: relay, onTask: () => "Done" });
    const alice = await launch({ name: "alice", network: relay });
    const propose = vi.spyOn(alice, "propose");

    const started = parse(
      await textTool(alice, "delegate_task").execute({
        agent: "worker",
        task: "Go",
        wait: false,
      }),
    );

    expect(started).toMatchObject({ status: "working" });
    expect(propose.mock.calls[0]?.[2]).not.toHaveProperty("watch");
    await expect(
      textTool(alice, "delegate_task").execute({
        agent: "worker",
        task: "Go",
        watch: "batch",
      }),
    ).resolves.toMatch(/^Error: Pass onWatchResolved to connect\(\)/);
  });

  it("list_tasks lists delegated tasks through the relay, filtered as the model asks", async () => {
    const page = { tasks: [], next: "c2" };
    const listTasks = vi.fn<(query: TaskQuery) => Promise<TaskPage>>(
      async () => page,
    );
    const alice = await launch({
      name: "alice",
      network: taskRelay(listTasks),
    });
    const tool = textTool(alice, "list_tasks");

    expect(tool.inputSchema.properties.statuses).toEqual({
      type: ["array", "null"],
      description: expect.any(String),
      items: { type: "string", enum: expect.arrayContaining(["working"]) },
    });
    expect(tool.inputSchema.properties.unread).toMatchObject({
      type: ["boolean", "null"],
    });
    expect(
      parse(
        await tool.execute({
          statuses: ["working", "failed"],
          agent: "worker",
          watch: "batch",
          unread: true,
          cursor: "c1",
        }),
      ),
    ).toEqual(page);
    expect(listTasks).toHaveBeenCalledWith({
      statuses: ["working", "failed"],
      agent: "worker",
      watch: "batch",
      unread: true,
      cursor: "c1",
    });
    await expect(tool.execute({ statuses: ["done"] })).resolves.toBe(
      'Error: "statuses" must be one of proposed, requires_action, working, completed, failed, canceled, rejected',
    );
    await expect(tool.execute({ unread: "yes" })).resolves.toBe(
      'Error: "unread" must be true or false',
    );
  });

  it("delegate_task follows up on an ended task, send_message asks about it, and recall_task recalls it", async () => {
    const relay = new ScriptedRelay();
    const seen: (string | undefined)[] = [];
    const worker = await launch({
      name: "worker",
      network: relay,
      onTask: (task) => `Draft ${task.previous ? 2 : 1}`,
      onMessage: (message) => {
        seen.push(message.task?.id);
        return "Noted";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const delegate = textTool(alice, "delegate_task");

    const first = parse(
      await delegate.execute({ agent: "worker", task: "Draft a post" }),
    );
    const recap = recapOf(String(first.taskId));
    relay.recall = async () => recap;
    relay.recapNext(recap);
    relay.recapNext(recap);
    const second = parse(
      await delegate.execute({
        agent: "worker",
        task: "Shorter",
        follows: first.taskId,
      }),
    );
    await textTool(alice, "send_message").execute({
      agent: "worker",
      text: "Thanks",
      taskId: second.taskId,
    });
    const recalled = parse(
      await textTool(worker, "recall_task").execute({
        requester: "alice",
        taskId: first.taskId,
      }),
    );

    expect(second.artifacts).toMatchObject([{ text: "Draft 2" }]);
    expect(seen).toEqual([first.taskId]);
    expect(recalled).toMatchObject({
      id: first.taskId,
      artifacts: [{ type: "text", text: "Draft 1" }],
    });
  });

  it("list_tasks tells the model when the relay doesn't list tasks", async () => {
    const alice = await launch({ name: "alice", network: new MemoryRelay() });

    await expect(textTool(alice, "list_tasks").execute({})).resolves.toBe(
      "Error: This relay doesn't list tasks",
    );
  });

  it("delegate_task cancels the delegated task when the current task is canceled", async () => {
    const relay = new MemoryRelay();
    let executed: IncomingTask | undefined;
    await launch({
      name: "worker",
      network: relay,
      onTask: (task) => {
        executed = task;
        return aborted(task.signal);
      },
    });

    await launch({
      name: "manager",
      network: relay,
      onTask: async (task, agent) => {
        await textTool(agent, "delegate_task").execute({
          agent: "worker",
          task: task.text,
        });
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("manager", "Go");
    await vi.waitFor(() => expect(executed).toBeDefined());
    await task.cancel();

    await vi.waitFor(() => expect(executed?.signal.aborted).toBe(true));
  });

  it("list_past_tasks lists the current task's past ones by the taskId recall_task takes", async () => {
    const relay = new ScriptedRelay();
    relay.history = async () => ({
      tasks: [
        {
          requester: "alice",
          id: "t0",
          status: "completed",
          hasResult: true,
          createdAt: new Date("2026-01-05T08:00:00Z"),
          endedAt: new Date("2026-01-05T08:01:00Z"),
        },
      ],
    });
    const listed: string[] = [];
    await launch({
      name: "worker",
      network: relay,
      onTask: async (_task, agent) => {
        listed.push(await textTool(agent, "list_past_tasks").execute({}));
        return "Draft";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    await (await alice.propose("worker", "1")).result();

    expect(listed.map(parse)).toEqual([
      {
        tasks: [
          {
            taskId: "t0",
            requester: "alice",
            status: "completed",
            hasResult: true,
            createdAt: "2026-01-05T08:00:00.000Z",
            endedAt: "2026-01-05T08:01:00.000Z",
          },
        ],
      },
    ]);
    await expect(textTool(alice, "list_past_tasks").execute({})).resolves.toBe(
      "No task is in progress, so it has no past tasks.",
    );
  });

  it("publish_update sends progress for the current task, revising an earlier update by its updateId", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (_task, agent) => {
        const publish = textTool(agent, "publish_update");
        const sent = await publish.execute({
          text: "Editing main.ts",
          status: "working",
        });

        const { updateId } = JSON.parse(sent) as { updateId: string };
        await publish.execute({ text: "Edited main.ts", updateId });
        await publish.execute({ text: "Tests failed", status: "failed" });
        return "Done";
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");
    const [first, second, third] = await collect(task.events());

    expect([first, second, third]).toMatchObject([
      { type: "update", text: "Editing main.ts", status: "working" },
      { type: "update", text: "Edited main.ts", status: "completed" },
      { type: "update", text: "Tests failed", status: "failed" },
    ]);
    expect(second).toHaveProperty("key", first?.type === "update" && first.key);
    expect(third).not.toHaveProperty(
      "key",
      first?.type === "update" && first.key,
    );
    await expect(
      textTool(alice, "publish_update").execute({ text: "Hi", status: "done" }),
    ).resolves.toBe("No task is in progress, so the update was not sent.");

    expect(
      await textTool(alice, "publish_update").execute({ text: "Hi" }),
    ).toBe("No task is in progress, so the update was not sent.");
  });

  it("forward_artifact delivers an artifact a delegated task returned as a result of the current task", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: () => [
        "Summary",
        new File(["abc"], "data.csv", { type: "text/csv" }),
      ],
    });

    const replies: string[] = [];
    await launch({
      name: "planner",
      network: relay,
      onTask: async (_task, agent) => {
        const output = await textTool(agent, "delegate_task").execute({
          agent: "worker",
          task: "Summarize",
        });

        const { taskId, artifacts } = JSON.parse(output) as {
          taskId: string;
          artifacts: { id: string }[];
        };

        const forward = textTool(agent, "forward_artifact");
        for (const { id } of [...artifacts, { id: "missing" }]) {
          replies.push(await forward.execute({ taskId, artifactId: id }));
        }

        return "Forwarded";
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("planner", "Go");
    const [summary, file, done] = await task.result();

    expect(summary).toMatchObject({ type: "text", text: "Summary" });
    expect(file?.type === "file" && (await file.text())).toBe("abc");
    expect(file).toMatchObject({ name: "data.csv" });
    expect(done).toMatchObject({ text: "Forwarded" });

    expect(replies).toEqual([
      expect.stringMatching(/^Forwarded artifact /),
      expect.stringMatching(/^Forwarded artifact /),
      expect.stringMatching(/returned no artifact "missing"/),
    ]);

    expect(
      await textTool(alice, "forward_artifact").execute({
        taskId: "t",
        artifactId: "a",
      }),
    ).toBe("No task is in progress, so the artifact was not forwarded.");
  });

  it("offers no forward_artifact unless forward.files allows it", async () => {
    const relay = new MemoryRelay();
    const agent = await launch({
      name: "alice",
      network: relay,
      forward: { files: false },
    });

    expect(agent.tools.map(({ name }) => name)).not.toContain(
      "forward_artifact",
    );
  });

  it("deliver_file delivers a named file as an artifact of the current task", async () => {
    const relay = new MemoryRelay();
    await launch({
      name: "worker",
      network: relay,
      onTask: async (_task, agent) => {
        const deliver = textTool(agent, "deliver_file");
        await deliver.execute({
          name: "data.csv",
          content: "a,b\n1,2\n",
          mimeType: "text/csv",
        });

        return deliver.execute({
          name: "notes.txt",
          content: "Plain notes",
          mimeType: null,
        });
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");

    expect(await task.result()).toEqual([
      {
        id: expect.any(String),
        type: "text",
        name: "data.csv",
        mimeType: "text/csv",
        text: "a,b\n1,2\n",
      },
      {
        id: expect.any(String),
        type: "text",
        name: "notes.txt",
        text: "Plain notes",
      },
      { id: expect.any(String), type: "text", text: "Delivered notes.txt." },
    ]);
  });

  it("deliver_file requires a name and content, and a task in progress", async () => {
    const relay = new MemoryRelay();
    const outputs: string[] = [];
    await launch({
      name: "worker",
      network: relay,
      onTask: async (_task, agent) => {
        const deliver = textTool(agent, "deliver_file");
        outputs.push(await deliver.execute({ content: "Unnamed" }));
        outputs.push(await deliver.execute({ name: "empty.txt", content: "" }));
      },
    });

    const alice = await launch({ name: "alice", network: relay });

    const task = await alice.propose("worker", "Go");

    expect(await task.result()).toEqual([]);
    expect(outputs).toEqual([
      'Error: "name" must be a non-empty string',
      'Error: "content" must be a non-empty string',
    ]);
    expect(
      await textTool(alice, "deliver_file").execute({
        name: "a.txt",
        content: "Hi",
      }),
    ).toBe("No task is in progress, so the file was not delivered.");
  });
});
