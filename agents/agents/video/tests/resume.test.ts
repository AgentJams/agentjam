import { ModelServices as SharedModelServices } from "@agentjam/lib-models";
import { artifactText } from "@agentjam/lib-testing";
import { type Agent, attachment, create, MemoryRelay } from "@agentjam/sdk";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME, MAKE_SKILL } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { DEFAULT_MODEL } from "../src/model/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import type { StudioReport } from "../src/studio/types.js";
import {
  bash,
  briefStep,
  builderModel,
  buildShots,
  finish,
  reviewerModel,
  stubStudio,
  stubVid,
  submit,
  writePage,
} from "./studioFakes.js";
import type { FakeStudio } from "./types.js";

const INTERRUPTED = "interrupted";

const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });

let network: MemoryRelay;
let requester: Agent;
let sessions: Agent[];
let director: MockLanguageModelV4;
let builders: MockLanguageModelV4;
let studio: FakeStudio;
let hanging: boolean;

const direct = (
  steps: (LanguageModelV4GenerateResult | typeof INTERRUPTED)[],
) => {
  const remaining = [...steps];

  director = new MockLanguageModelV4({
    modelId: DEFAULT_MODEL,
    doGenerate: async ({ abortSignal }) => {
      const step = remaining.shift();

      if (step === undefined)
        throw new Error(
          "The director was asked for a step its script doesn't have",
        );

      if (step !== INTERRUPTED) return step;

      hanging = true;

      return untilAborted(abortSignal);
    },
  });
};

const interrupted = () => vi.waitFor(() => expect(hanging).toBe(true));

const connectVideo = async () => {
  const handle = await create({
    name: AGENT_NAME,
    network,
    upsert: true,
    ...AgentServices.profile(),
  });

  const session = await handle.connect(
    AgentServices.connection(() => ({
      script: director,
      animation: builders,
      review: reviewerModel(),
      objectOutput: SharedModelServices.objectOutput(DEFAULT_MODEL),
    })),
  );

  sessions.push(session);

  return session;
};

const proposeEdit = () =>
  requester.propose(AGENT_NAME, "Edit this video", {
    skill: MAKE_SKILL,
    input: { instructions: "Put STUCK IN THE STONE AGE behind my head" },
    attachments: [
      attachment("fake source video", {
        name: "launch.mp4",
        mimeType: "video/mp4",
      }),
    ],
  });

const attempts = () =>
  vi.mocked(SandboxServices.forTask).mock.calls.map(([task]) => task.resumed);

const kept = () =>
  Promise.all(
    vi.mocked(SandboxServices.release).mock.results.map(({ value }) => value),
  );

const ingests = () =>
  studio.commands.filter((command) => command.startsWith("vid ingest"));

beforeEach(async () => {
  network = new MemoryRelay();
  sessions = [];
  hanging = false;
  studio = stubStudio();
  builders = builderModel({ "stone-age": [writePage(), submit()] });
  requester = await (await create({ name: "alice", network })).connect();

  stubVid(studio);
  vi.spyOn(SandboxServices, "carryOver").mockResolvedValue(undefined);

  vi.spyOn(SandboxServices, "forTask").mockImplementation(async (task) => ({
    workspace: studio.workspace,
    origin: task.resumed ? "reopened" : "opened",
  }));

  await connectVideo();
});

afterEach(async () => {
  await requester.close();
  await Promise.all(sessions.map((session) => session.close()));
});

describe("Resuming an edit in another session", () => {
  it("reopens the sandbox and carries on from the saved edit, without reading the footage or building its shots again", async () => {
    direct([
      briefStep(),
      bash("vid new stone-age --start 3 --end 8"),
      buildShots(),
      INTERRUPTED,
      finish(),
    ]);

    const task = await proposeEdit();

    await interrupted();
    await sessions[0]?.close();

    expect(SandboxServices.close).not.toHaveBeenCalled();

    await connectVideo();

    const result = await task.result();
    const report: StudioReport = JSON.parse(artifactText(result, "qc.json"));

    expect(attempts()).toEqual([false, true]);

    expect(SandboxServices.carryOver).toHaveBeenCalledWith(
      studio.workspace,
      expect.any(Number),
    );

    expect(await kept()).toEqual([false, true]);
    expect(SandboxServices.close).not.toHaveBeenCalled();
    expect(ingests()).toHaveLength(1);
    expect(builders.doGenerateCalls).toHaveLength(2);

    expect(report.shots.map(({ id, rendered }) => [id, rendered])).toEqual([
      ["stone-age", true],
    ]);

    expect(report.directions).toEqual({ total: 1, met: 1 });
    expect(report.budget.directorSteps).toBe(3);

    expect(result.map(({ name }) => name)).toEqual([
      "edited.mp4",
      "edit-project.zip",
      "storyboard.md",
      "qc.json",
    ]);
  });

  it("starts over in a new sandbox when the interrupted attempt's sandbox is gone", async () => {
    direct([
      briefStep(),
      bash("vid new stone-age --start 3 --end 8"),
      INTERRUPTED,
      briefStep(),
      finish(),
    ]);

    vi.mocked(SandboxServices.forTask).mockResolvedValue({
      workspace: studio.workspace,
      origin: "opened",
    });

    const task = await proposeEdit();

    await interrupted();
    await sessions[0]?.close();
    await connectVideo();
    await task.result();

    expect(attempts()).toEqual([false, true]);
    expect(SandboxServices.carryOver).not.toHaveBeenCalled();
    expect(ingests()).toHaveLength(2);
    expect(await kept()).toEqual([false, true]);
  });

  it("keeps the sandbox of a canceled edit for a follow-up, and never resumes the edit", async () => {
    direct([
      briefStep(),
      bash("vid new stone-age --start 3 --end 8"),
      INTERRUPTED,
    ]);

    const task = await proposeEdit();

    await interrupted();
    await task.cancel("Changed my mind");

    await vi.waitFor(() =>
      expect(SandboxServices.release).toHaveBeenCalledTimes(1),
    );

    expect(await kept()).toEqual([true]);
    expect(attempts()).toEqual([false]);
  });
});
