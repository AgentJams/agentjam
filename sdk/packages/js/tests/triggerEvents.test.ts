import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import type {
  Envelope,
  FiredEvent,
  IncomingTask,
  JsonObject,
  OutgoingTask,
  Trigger,
  TriggerEvent,
} from "../src/index.js";
import { defineSkill, defineTrigger, MemoryRelay } from "../src/index.js";
import {
  type GitHubPullRequestData,
  githubConnection,
  githubTriggers,
} from "../src/platforms/github.js";
import { drain, launch, manualRelay } from "./helpers.js";

const githubAccount = githubConnection({
  clientId: "client",
  clientSecret: "secret",
  redirectUri: "https://example.com/callback",
  scopes: ["repo"],
});

const sentryErrorSchema = z.object({
  issue: z.string().trim().min(1),
  level: z.enum(["error", "fatal"]),
});

type SentryError = z.infer<typeof sentryErrorSchema>;

const errorReported = defineTrigger({
  description: "Sentry reports an error",
  config: { type: "object" },
  event: sentryErrorSchema,
  onScheduleActive: () => {},
});

const deployed = defineTrigger({
  description: "A deploy finishes",
  config: { type: "object" },
  onScheduleActive: () => {},
});

/** Connects a "watcher" whose skill runs on a typed "error_reported" trigger, and an "alice" whose schedule of it fires `event`. */
const fireError = async (event: TriggerEvent<SentryError>) => {
  const events: FiredEvent[] = [];
  const triage = defineSkill({
    name: "triage",
    description: "Triages errors",
    runsAs: ["trigger"],
    triggers: {
      error_reported: defineTrigger({
        ...errorReported,
        onScheduleActive: (_schedule, { fire }) => fire(event),
      }),
    },
    perform: (task) => {
      events.push(task.event);
      return `Triaged ${task.event.data.issue}`;
    },
  });
  const network = new MemoryRelay();
  await launch({ name: "watcher", network, skills: [triage] });
  const alice = await launch({ name: "alice", network });

  const schedule = await alice.schedule("watcher", "Triage errors", {
    skill: "triage",
    trigger: { name: "error_reported", config: {} },
  });
  const runs: OutgoingTask[] = [];
  void drain(schedule.runs(), runs);
  await vi.waitFor(() => expect(runs).toHaveLength(1));

  return { run: runs[0], events };
};

/** Connects a "watcher" with `triggers` on a manual relay, and delivers it a run of an event naming `trigger`, if any. */
const deliverRun = async (
  triggers: Record<string, Trigger>,
  {
    trigger,
    eventData = { issue: " 42 ", level: "error" },
  }: { trigger?: string; eventData?: JsonObject | null } = {},
) => {
  const { relay, deliver, sent } = manualRelay();
  const events: unknown[] = [];
  const triage = defineSkill({
    name: "triage",
    description: "Triages errors",
    triggers,
    perform: (task) => {
      events.push(task.event);
    },
  });
  await launch({ name: "watcher", network: relay, skills: [triage] });
  const recur: Envelope = {
    type: "task.recur",
    id: "s1:1:notice",
    from: "alice",
    to: "watcher",
    scheduleId: "s1",
    taskId: "s1:1",
    run: 1,
    text: "Triage errors",
    skill: "triage",
    eventId: "e1",
    summary: "TypeError",
    ...(eventData && { eventData }),
    ...(trigger && { event: { trigger } }),
  };

  await deliver(recur);
  await vi.waitFor(() =>
    expect(
      sent.find(({ type }) => type === "task.complete" || type === "task.fail"),
    ).toBeDefined(),
  );

  return { events, sent };
};

describe("typed trigger events", () => {
  it("hand perform the event data its trigger's schema parsed, with the trigger's name", async () => {
    const { run, events } = await fireError({
      id: "e1",
      summary: "TypeError in checkout",
      data: { issue: " 42 ", level: "error" },
    });

    await expect(run?.result()).resolves.toMatchObject([
      { text: "Triaged 42" },
    ]);
    expect(events).toEqual([
      {
        id: "e1",
        summary: "TypeError in checkout",
        name: "error_reported",
        data: { issue: "42", level: "error" },
      },
    ]);
  });

  it("fail a run whose event data the schema refuses, naming the trigger", async () => {
    const { run, events } = await fireError({
      id: "e1",
      summary: "Blank error",
      data: { issue: "   ", level: "error" },
    });

    await expect(run?.result()).rejects.toThrow(
      `Event data of the "error_reported" trigger doesn't match its schema: data/issue:`,
    );
    expect(events).toEqual([]);
  });

  it("parse by the skill's only trigger when the relay names none", async () => {
    const { events } = await deliverRun({ error_reported: errorReported });

    expect(events).toEqual([
      {
        id: "e1",
        summary: "TypeError",
        name: "error_reported",
        data: { issue: "42", level: "error" },
      },
    ]);
  });

  it("parse by the schema of the trigger the relay names among several", async () => {
    const { events } = await deliverRun(
      { deployed, error_reported: errorReported },
      { trigger: "error_reported" },
    );

    expect(events).toEqual([
      {
        id: "e1",
        summary: "TypeError",
        name: "error_reported",
        data: { issue: "42", level: "error" },
      },
    ]);
  });

  it("fail a run before perform when the relay names none of several triggers", async () => {
    const { events, sent } = await deliverRun({
      error_reported: errorReported,
      deployed,
    });

    expect(events).toEqual([]);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "task.fail",
        taskId: "s1:1",
        error: `Event "e1" didn't name which of the "triage" skill's triggers fired it`,
      }),
    );
  });

  it("fail a run before perform when the relay names a trigger the skill doesn't declare", async () => {
    const { events, sent } = await deliverRun(
      { error_reported: errorReported },
      { trigger: "deployed" },
    );

    expect(events).toEqual([]);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "task.fail",
        taskId: "s1:1",
        error: `Event "e1" named the "deployed" trigger, which the "triage" skill doesn't declare`,
      }),
    );
  });

  it("hand perform the event the relay names for a skill that declares no triggers", async () => {
    const { events } = await deliverRun({}, { trigger: "deployed" });

    expect(events).toEqual([
      {
        id: "e1",
        summary: "TypeError",
        name: "deployed",
        data: { issue: " 42 ", level: "error" },
      },
    ]);
  });

  it("fail a run of a preset trigger whose event data doesn't match the type it declares", async () => {
    const { events, sent } = await deliverRun(
      {
        pull_request_opened: githubTriggers(githubAccount).pull_request_opened,
      },
      { eventData: { repository: "acme/shop", number: "7" } },
    );

    expect(events).toEqual([]);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "task.fail",
        error: expect.stringContaining(
          `Event data of the "pull_request_opened" trigger doesn't match its schema: data/repositoryId:`,
        ),
      }),
    );
  });

  it("hand perform an empty object as the data of an event fired without any", async () => {
    const { events } = await deliverRun({ deployed }, { eventData: null });

    expect(events).toEqual([
      { id: "e1", summary: "TypeError", name: "deployed", data: {} },
    ]);
  });

  it("type each event's data by its trigger's name, and the event as set for a trigger-only skill", () => {
    defineTrigger({
      ...errorReported,
      onScheduleActive: (_schedule, { fire }) => {
        expectTypeOf(fire)
          .parameter(0)
          .toEqualTypeOf<TriggerEvent<SentryError>>();
      },
    });

    defineSkill({
      name: "typed",
      description: "Types its events",
      triggers: { error_reported: errorReported, deployed },
      perform: (task) => {
        expectTypeOf(task.event?.name).toEqualTypeOf<
          "error_reported" | "deployed" | undefined
        >();
        if (task.event?.name === "error_reported") {
          expectTypeOf(task.event.data).toEqualTypeOf<SentryError>();
        }
        if (task.event?.name === "deployed") {
          expectTypeOf(task.event.data).toEqualTypeOf<JsonObject>();
        }
      },
    });

    defineSkill({
      name: "triggered",
      description: "Runs only on triggers",
      runsAs: ["trigger"],
      triggers: { error_reported: errorReported },
      perform: (task) => {
        expectTypeOf(task.event.data).toEqualTypeOf<SentryError>();
      },
    });

    defineSkill({
      name: "review",
      description: "Reviews pull requests",
      runsAs: ["trigger"],
      triggers: {
        pull_request_opened: githubTriggers(githubAccount).pull_request_opened,
      },
      perform: (task) => {
        expectTypeOf(task.event.data).toEqualTypeOf<GitHubPullRequestData>();
      },
    });

    defineSkill({
      name: "any",
      description: "Runs any way",
      runsAs: ["trigger", "oneOff"],
      triggers: { error_reported: errorReported },
      perform: (task) => {
        expectTypeOf(task).toEqualTypeOf<
          IncomingTask<
            JsonObject | undefined,
            FiredEvent<{ error_reported: typeof errorReported }> | undefined
          >
        >();
      },
    });
  });
});
