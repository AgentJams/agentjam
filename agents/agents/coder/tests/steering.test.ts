import { TraceServices } from "@agentjam/lib-traces";
import {
  create,
  MemoryRelay,
  type Agent,
  type IncomingMessage,
  type IncomingTask,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { withChangesNote } from "../src/agent/utils.js";
import { TaskCheckpointCommands } from "../src/checkpoints/commands.js";
import {
  MAX_STEERING_ROUNDS,
  STEERING_POLL_INTERVAL_MS,
} from "../src/steering/constants.js";
import { SteeringServices } from "../src/steering/services.js";
import type { Change } from "../src/steering/types.js";

vi.mock("../src/checkpoints/commands.js");

const constructTask = () => {
  const queued: IncomingMessage[] = [];

  const task = {
    id: "task-1",
    from: "alice",
    openInbox: () => ({ take: () => queued.splice(0) }),
  } as unknown as IncomingTask;

  const steer = (id: string, text: string) =>
    queued.push({ id, text } as IncomingMessage);

  return { task, steer };
};

const savedChanges = () =>
  vi.mocked(TaskCheckpointCommands.saveChanges).mock.lastCall?.[1];

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(TraceServices, "record").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
});

describe("A task's steering", () => {
  it("takes each change from the task's inbox as it polls, and persists it to the checkpoint", async () => {
    vi.useFakeTimers();

    const { task, steer } = constructTask();
    const steering = SteeringServices.start(task);

    steer("m1", "Use cents");
    await vi.advanceTimersByTimeAsync(STEERING_POLL_INTERVAL_MS);

    expect(steering.changes).toEqual([
      { id: "m1", text: "Use cents", receivedAt: expect.any(Date) },
    ]);

    expect(TaskCheckpointCommands.saveChanges).toHaveBeenCalledWith(
      { requester: "alice", taskId: "task-1" },
      steering.changes,
    );

    await SteeringServices.end(task);
  });

  it("hands a pending change out once, until it's released, and records it in the trace once applied", async () => {
    const { task, steer } = constructTask();
    const steering = SteeringServices.start(task);

    steer("m1", "Use cents");

    const taken = await steering.takePending();
    const retaken = await steering.takePending();

    steering.release(taken);
    const released = await steering.takePending();
    await steering.markApplied(released);

    expect(taken.map(({ text }) => text)).toEqual(["Use cents"]);
    expect(retaken).toEqual([]);
    expect(released).toEqual(taken);
    expect(await steering.hasPending()).toBe(false);

    expect(savedChanges()).toEqual([
      expect.objectContaining({ appliedAt: expect.any(Date) }),
    ]);

    expect(TraceServices.record).toHaveBeenCalledWith(task, {
      change: expect.objectContaining({ id: "m1", text: "Use cents" }),
    });

    await SteeringServices.end(task);
  });

  it("hands a listener the changes already pending and each one that arrives while it listens", async () => {
    vi.useFakeTimers();

    const { task, steer } = constructTask();
    const steering = SteeringServices.start(task);
    const heard: string[][] = [];

    steer("m1", "Use cents");

    await steering.listen(async (changes) => {
      heard.push(changes.map(({ text }) => text));
    });

    steer("m2", "Round down");
    await vi.advanceTimersByTimeAsync(STEERING_POLL_INTERVAL_MS);
    await steering.listen(undefined);
    steer("m3", "Keep the sign");
    await vi.advanceTimersByTimeAsync(STEERING_POLL_INTERVAL_MS);

    expect(heard).toEqual([["Use cents"], ["Round down"]]);
    expect((await steering.takePending()).map(({ id }) => id)).toEqual(["m3"]);

    await SteeringServices.end(task);
  });

  it("leaves a change pending when the listener fails on it", async () => {
    const { task, steer } = constructTask();
    const steering = SteeringServices.start(task);

    vi.spyOn(console, "error").mockImplementation(() => {});
    steer("m1", "Use cents");

    await steering.listen(async () => {
      throw new Error("sandbox gone");
    });

    expect(await steering.hasPending()).toBe(true);

    await SteeringServices.end(task);
  });

  it("replays the unapplied changes an earlier attempt persisted", async () => {
    const { task } = constructTask();

    const persisted: Change[] = [
      {
        id: "m1",
        text: "Use cents",
        receivedAt: new Date(0),
        appliedAt: new Date(1),
      },
      { id: "m2", text: "Round down", receivedAt: new Date(2) },
    ];

    const steering = SteeringServices.start(task, persisted);

    expect((await steering.takePending()).map(({ id }) => id)).toEqual(["m2"]);
    expect(SteeringServices.find(task)).toBe(steering);

    await SteeringServices.end(task);

    expect(SteeringServices.find(task)).toBeUndefined();
  });

  it(`allows ${MAX_STEERING_ROUNDS} rounds of applying changes outside a pi run`, async () => {
    const { task } = constructTask();
    const steering = SteeringServices.start(task);

    const rounds = Array.from({ length: MAX_STEERING_ROUNDS + 1 }, () =>
      steering.claimRound(),
    );

    expect(rounds.filter(Boolean)).toHaveLength(MAX_STEERING_ROUNDS);
    expect(rounds.at(-1)).toBe(false);

    await SteeringServices.end(task);
  });
});

describe("The report of a steered task", () => {
  it("lists each change, applied or not, and asks for a follow-up with those that weren't", () => {
    const changes: Change[] = [
      {
        id: "m1",
        text: "Use\n cents",
        receivedAt: new Date(0),
        appliedAt: new Date(1),
      },
      { id: "m2", text: "Round down", receivedAt: new Date(2) },
    ];

    const note = withChangesNote("Opened #12", changes);

    expect(note).toContain("## Changes during the task");
    expect(note).toContain("- Applied: Use cents\n- Not applied: Round down");
    expect(note).toContain("propose a follow-up");
    expect(withChangesNote("Opened #12", [])).toBe("Opened #12");
  });
});

describe("The coder's messages", () => {
  let network: MemoryRelay;
  let requester: Agent;
  let coder: Agent;

  beforeEach(async () => {
    network = new MemoryRelay();

    const handle = await create({
      name: AGENT_NAME,
      network,
      ...AgentServices.profile(),
    });

    coder = await handle.connect(AgentServices.connection());
    requester = await (await create({ name: "alice", network })).connect();
  });

  afterEach(async () => {
    await requester.close();
    await coder.close();
  });

  it("decline anything but a change to a running task, saying how to ask for work", async () => {
    const reply = await requester.send(AGENT_NAME, "Can you fix my tests?");

    expect(reply.text).toContain("only takes changes to a task it's running");
  });
});
