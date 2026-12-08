import { describe, expect, it, vi } from "vitest";
import type { Agent, IncomingTask, ScheduleOptions } from "../src/index.js";
import { MemoryRelay } from "../src/index.js";
import { chart, notes } from "./files.js";
import { launch, type LaunchOptions } from "./helpers.js";

const parse = (output: string) => JSON.parse(output) as Record<string, unknown>;

const callTool = async (agent: Agent, name: string, input: unknown) => {
  const found = agent.tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`${agent.name} has no tool named ${name}`);

  return (await found.execute(input)).text;
};

/**
 * Connects an "analyst" that records the files of each task, a "writer" that returns a draft, a "planner" whose model
 * runs `work`, and an "alice".
 */
const setup = async (
  work: (task: IncomingTask, agent: Agent) => Promise<string>,
  alice: Partial<LaunchOptions> = {},
) => {
  const relay = new MemoryRelay();
  const received: { name: string; text: string }[] = [];
  await launch({
    name: "analyst",
    network: relay,
    onTask: async (task) => {
      for (const file of task.attachments) {
        received.push({ name: file.name, text: await file.text() });
      }

      return "Analyzed";
    },
  });

  await launch({
    name: "writer",
    network: relay,
    onTask: () => [
      new File(["Draft 1"], "draft.md", { type: "text/markdown" }),
    ],
  });

  await launch({ name: "planner", network: relay, onTask: work });
  const requester = await launch({ name: "alice", network: relay, ...alice });

  return { received, requester };
};

describe("attachments in network tools", () => {
  it("delegate_task attaches a file the current task came with", async () => {
    const replies: string[] = [];
    const { received, requester } = await setup(async (task, agent) => {
      replies.push(
        await callTool(agent, "delegate_task", {
          agent: "analyst",
          task: "Analyze this",
          attachments: [{ fileId: task.attachments[0]?.id, taskId: null }],
        }),
      );

      return "Done";
    });

    const task = await requester.propose("planner", "Plan", {
      attachments: [notes],
    });
    await task.result();

    expect(received).toEqual([{ name: "notes.csv", text: "a,b\n1,2" }]);
    expect(parse(replies[0] ?? "")).toMatchObject({
      artifacts: [{ text: "Analyzed" }],
    });
  });

  it("delegate_task attaches a result that a delegated task returned", async () => {
    const { received, requester } = await setup(async (_task, agent) => {
      const draft = parse(
        await callTool(agent, "delegate_task", {
          agent: "writer",
          task: "Draft it",
        }),
      );

      const [result] = draft.artifacts as { id: string }[];
      await callTool(agent, "delegate_task", {
        agent: "analyst",
        task: "Check the draft",
        attachments: [{ fileId: result?.id, taskId: draft.taskId }],
      });

      return "Done";
    });

    const task = await requester.propose("planner", "Plan");
    await task.result();

    expect(received).toEqual([{ name: "draft.md", text: "Draft 1" }]);
  });

  it("send_message attaches files, and a reply's files can be attached again", async () => {
    const replies: string[] = [];
    const messages: string[] = [];
    const { received, requester } = await setup(
      async (task, agent) => {
        const answer = parse(
          await callTool(agent, "send_message", {
            agent: "alice",
            text: "Which chart?",
            attachments: [{ fileId: task.attachments[0]?.id, taskId: null }],
          }),
        );

        const [file] = answer.attachments as { id: string }[];
        replies.push(
          await callTool(agent, "delegate_task", {
            agent: "analyst",
            task: "Analyze the chart",
            attachments: [{ fileId: file?.id, taskId: answer.taskId }],
          }),
        );

        return "Done";
      },
      {
        onMessage: async (message) => {
          for (const file of message.attachments) messages.push(file.name);

          return { text: "This one", attachments: [chart] };
        },
      },
    );

    const task = await requester.propose("planner", "Plan", {
      attachments: [notes],
    });
    await task.result();

    expect(messages).toEqual(["notes.csv"]);
    expect(received).toEqual([expect.objectContaining({ name: "chart.png" })]);
  });

  it("refuses files the current task never received", async () => {
    const replies: string[] = [];
    const { requester } = await setup(async (task, agent) => {
      const attach = (fileId: string, taskId: string | null) =>
        callTool(agent, "delegate_task", {
          agent: "analyst",
          task: "Analyze this",
          attachments: [{ fileId, taskId }],
        });

      replies.push(
        await attach("missing", null),
        await attach("missing", task.id),
      );

      return "Done";
    });

    const task = await requester.propose("planner", "Plan");
    await task.result();

    expect(replies).toEqual([
      'Error: The current task came with no file "missing"',
      expect.stringMatching(/returned no file "missing" while you worked/),
    ]);
  });

  it("refuses attachments outside a task", async () => {
    const { requester } = await setup(async () => "Done");

    const output = await callTool(requester, "delegate_task", {
      agent: "analyst",
      task: "Analyze this",
      attachments: [{ fileId: "notes", taskId: null }],
    });

    expect(output).toBe(
      "Error: No task is in progress, so there are no files to attach",
    );
  });

  it("schedule_task attaches files to every run", async () => {
    const options: ScheduleOptions[] = [];
    const { requester } = await setup(async (task, agent) => {
      vi.spyOn(agent, "schedule").mockImplementation((_to, _text, given) => {
        options.push(given);
        return Promise.reject(new Error("Not scheduled"));
      });

      await callTool(agent, "schedule_task", {
        agent: "analyst",
        task: "Analyze this daily",
        cron: "0 9 * * *",
        attachments: [{ fileId: task.attachments[0]?.id, taskId: null }],
      }).catch(() => "");

      return "Done";
    });

    const task = await requester.propose("planner", "Plan", {
      attachments: [notes],
    });
    await task.result();

    expect(options[0]?.attachments).toEqual([
      expect.objectContaining({ name: "notes.csv" }),
    ]);
  });

  it("describes each attachment as a file id and an optional task id", async () => {
    const { requester } = await setup(async () => "Done");
    const delegate = requester.tools.find(
      ({ name }) => name === "delegate_task",
    );

    expect(delegate?.inputSchema.properties.attachments).toMatchObject({
      type: ["array", "null"],
      items: {
        type: "object",
        properties: {
          fileId: { type: "string" },
          taskId: { type: ["string", "null"] },
        },
        required: ["fileId", "taskId"],
        additionalProperties: false,
      },
    });
  });
});
