import {
  ModelServices as SharedModelServices,
  type SupportedModel,
} from "@agentjam/lib-models";
import { foldUpdates, watchUpdates } from "@agentjam/lib-testing";
import {
  attachment,
  create,
  MemoryRelay,
  TaskRejectedError,
  TimeoutError,
  type Agent,
  type Artifact,
  type IncomingMessage,
  type JsonObject,
  type OutgoingTask,
  type TaskRecap,
} from "@agentjam/sdk";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  EXPLAINER_SKILL,
  MAKE_SKILL,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { MAX_ANIMATION_STEPS } from "../src/animation/constants.js";
import { DEFAULT_MODEL } from "../src/model/constants.js";
import type { Project } from "../src/production/types.js";
import type { QualityReport } from "../src/quality/types.js";
import { FINAL_RENDER, PREVIEW_RENDER } from "../src/sandbox/constants.js";
import type { DraftScript } from "../src/script/types.js";
import { scriptBeats, toScript } from "../src/script/utils.js";
import { StudioServices } from "../src/studio/services.js";
import type { StudioEdit, StudioReport } from "../src/studio/types.js";
import { DEFAULT_STYLE_ID } from "../src/style/constants.js";
import type { StillScores } from "../src/style/types.js";
import {
  BROKEN_CODE,
  CLIP_SECONDS,
  FAKE_VIDEO,
  fakeSandbox,
  heardNarration,
  remoteFile,
  replyStep,
  reviewStep,
  scriptStep,
  stubCartesia,
  stubSandbox,
  textStep,
  toolCallStep,
} from "./fakes.js";
import type { FakeFile } from "./types.js";

const REQUESTER_NAME = "dana-the-requester";
const FAKE_CAPTIONS = "1\n00:00:00,000 --> 00:00:01,000\nWelcome\n";
const WORKING_CODE = "class Scene1(NarratedScene): ...";
const REVISED_CODE = "class Scene1(NarratedScene): ...  # revised";

const PYTHAGORAS_SCRIPT: DraftScript = {
  title: "Why a² + b² = c²",
  scenes: [
    {
      title: "Squares on the sides",
      visualPlan:
        "A right triangle in the center, with squares drawn on each side",
      beats: [
        {
          narration:
            "Take any right triangle, with two short legs and one long side.",
          visuals:
            "A white right triangle is drawn in the center, its long side labeled c",
          onScreenText: ["c"],
        },
        {
          narration: "Now draw a square on each of its three sides.",
          visuals:
            "Blue, green and yellow squares grow outward from the three sides",
          onScreenText: [],
        },
      ],
    },
  ],
};

const scriptWith = (narration: string): DraftScript => ({
  ...PYTHAGORAS_SCRIPT,
  scenes: [
    ...PYTHAGORAS_SCRIPT.scenes,
    {
      title: "Rearranging",
      visualPlan: "Four copies of the triangle inside one big square",
      beats: [
        {
          narration,
          visuals:
            "The four triangles slide into a new arrangement inside the big square",
          onScreenText: [],
        },
      ],
    },
  ],
});

const twoScenes = scriptWith(
  "Slide the four triangles around, and the leftover area never changes.",
);

const revisedTwoScenes = scriptWith(
  "Slide the four triangles around, and the empty area stays exactly the same.",
);

let network: MemoryRelay;
let scriptModel: MockLanguageModelV4;
let animationModel: MockLanguageModelV4;
let reviewModel: MockLanguageModelV4;
let chosenModels: SupportedModel[];
let video: Agent;
let requester: Agent;
let chargedCents: number;
let replies: string[];
let requesterMessages: IncomingMessage[];
let unansweredSends: boolean;
let trimmedRecap: TaskRecap | undefined;
let taskUpdates: string[];

const speechRequest = (init?: RequestInit) => {
  if (typeof init?.body !== "string") {
    throw new Error("Expected a speech request with a JSON body");
  }

  return JSON.parse(init.body);
};

const proposeExplainer = (input: JsonObject) =>
  requester.propose(AGENT_NAME, "Make an explainer video", {
    skill: EXPLAINER_SKILL,
    input: { style: DEFAULT_STYLE_ID, ...input },
  });

const calls = (model: MockLanguageModelV4) =>
  vi.mocked(model.doGenerate).mock.calls.map(([options]) => options);

const toolResultText = (call: LanguageModelV4CallOptions | undefined) =>
  JSON.stringify(call?.prompt.at(-1)?.content);

const textArtifact = (result: Artifact[], name: string) => {
  const found = result.find(
    (item) => item.type === "text" && item.name === name,
  );

  if (found?.type !== "text") throw new Error(`Expected a ${name} artifact`);

  return found.text;
};

const fileText = (result: Artifact[], name: string) => {
  const found = result.find(
    (item) => item.type === "file" && item.name === name,
  );

  if (found?.type !== "file") throw new Error(`Expected a ${name} file`);

  return found.text();
};

const qualityReport = (result: Artifact[]): QualityReport =>
  JSON.parse(textArtifact(result, "qc.json"));

const recap = (earlier: Partial<TaskRecap>): TaskRecap => ({
  id: "earlier-task",
  requester: REQUESTER_NAME,
  text: "Edit this video",
  skill: MAKE_SKILL,
  input: { instructions: "Skip the setup" },
  attachments: [],
  status: "completed",
  updates: [],
  artifacts: [],
  history: [],
  omitted: [],
  createdAt: new Date(),
  ...earlier,
});

const proposeEdit = (input: JsonObject, ...files: FakeFile[]) =>
  requester.propose(AGENT_NAME, "Edit this video", {
    skill: MAKE_SKILL,
    input,
    attachments: files.map(({ text, name, mimeType }) =>
      attachment(text, { name, mimeType }),
    ),
  });

const proposeFollowUp = (
  follows: string,
  input: JsonObject,
  ...files: FakeFile[]
) =>
  requester.propose(AGENT_NAME, "Change the edit", {
    skill: MAKE_SKILL,
    input,
    follows,
    attachments: files.map(({ text, name, mimeType }) =>
      attachment(text, { name, mimeType }),
    ),
  });

const workingAnimation = (code = WORKING_CODE) => [
  toolCallStep("renderScene", { code }),
  toolCallStep("submitScene", {}),
];

const classNameAnimator = async ({ prompt }: LanguageModelV4CallOptions) => {
  const className = /Class name: (\w+)/.exec(JSON.stringify(prompt))?.[1];

  return prompt.some(({ role }) => role === "tool")
    ? toolCallStep("submitScene", {})
    : toolCallStep("renderScene", {
        code: `class ${className}(NarratedScene): ...`,
      });
};

const mockSteps = (
  model: MockLanguageModelV4,
  steps: ReturnType<typeof reviewStep>[],
) => {
  model.doGenerate = steps.reduce(
    (mock, step) => mock.mockResolvedValueOnce(step),
    vi.fn<MockLanguageModelV4["doGenerate"]>(),
  );
};

beforeEach(async () => {
  network = new MemoryRelay();
  scriptModel = new MockLanguageModelV4({ modelId: DEFAULT_MODEL });
  animationModel = new MockLanguageModelV4({ modelId: DEFAULT_MODEL });
  reviewModel = new MockLanguageModelV4({ modelId: DEFAULT_MODEL });
  chosenModels = [];
  chargedCents = 0;
  replies = [];
  requesterMessages = [];
  unansweredSends = false;
  trimmedRecap = undefined;
  taskUpdates = [];

  mockSteps(scriptModel, [scriptStep(PYTHAGORAS_SCRIPT)]);
  mockSteps(reviewModel, [reviewStep()]);

  const connection = AgentServices.connection((model) => {
    chosenModels.push(model);

    return {
      script: scriptModel,
      animation: animationModel,
      review: reviewModel,
      objectOutput: SharedModelServices.objectOutput(model),
    };
  });

  const videoHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  video = await videoHandle.connect({
    ...connection,
    onTaskStarted: (task) => {
      const incrementCost = task.incrementCost.bind(task);
      const update = task.update.bind(task);

      if (trimmedRecap)
        Object.defineProperty(task, "previous", { value: trimmedRecap });

      if (unansweredSends) {
        vi.spyOn(task, "send").mockRejectedValue(new TimeoutError("No reply"));
      }

      vi.spyOn(task, "update").mockImplementation((text, options) => {
        taskUpdates.push(text);

        return update(text, options);
      });

      vi.spyOn(task, "incrementCost").mockImplementation((costCents) => {
        chargedCents += costCents;
        incrementCost(costCents);
      });
    },
  });

  const requesterHandle = await create({
    name: REQUESTER_NAME,
    network,
    description: "Requests explainer videos",
  });

  requester = await requesterHandle.connect({
    onMessage: (message) => {
      requesterMessages.push(message);

      return replies.shift() ?? "approve";
    },
  });
});

afterEach(async () => {
  await Promise.all([video, requester].map((agent) => agent.close()));
});

describe("proposals", () => {
  it("refuses a task without input", async () => {
    const proposal = requester.propose(AGENT_NAME, "Explain gravity", {
      skill: EXPLAINER_SKILL,
    });

    await expect(proposal).rejects.toThrow(/must include input/);
  });

  it("refuses a duration outside the supported range", async () => {
    const proposal = proposeExplainer({
      topic: "Gravity",
      durationSeconds: 3600,
    });

    await expect(proposal).rejects.toThrow(/doesn't match its schema/);
  });

  it("rejects a blank topic, which only the full schema catches", async () => {
    const proposal = proposeExplainer({ topic: "   " });

    await expect(proposal).rejects.toBeInstanceOf(TaskRejectedError);
  });

  it("rejects scheduled videos", async () => {
    const schedule = requester.schedule(AGENT_NAME, "A video a day", {
      skill: EXPLAINER_SKILL,
      input: { topic: "Gravity" },
      cron: { expression: "0 9 * * *" },
    });

    await expect(schedule).rejects.toThrow(/runs only as a one-off task/);
  });

  it("rejects videos when no text-to-speech provider is configured", async () => {
    vi.stubEnv("CARTESIA_API_KEY", "");

    await expect(proposeExplainer({ topic: "Gravity" })).rejects.toBeInstanceOf(
      TaskRejectedError,
    );
  });

  it("refuses a model the agent doesn't support", async () => {
    const proposal = proposeExplainer({ topic: "Gravity", model: "gpt-2" });

    await expect(proposal).rejects.toThrow(/doesn't match its schema/);
  });

  it("rejects a model whose provider has no API key", async () => {
    await expect(
      proposeExplainer({ topic: "Gravity", model: "gpt-6-luna" }),
    ).rejects.toThrow(/gpt-6-luna isn't available/);
  });
});

describe("models", () => {
  beforeEach(() => {
    stubCartesia();
    stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));
    mockSteps(animationModel, workingAnimation());
  });

  it("makes a video with Claude Opus 5.5 by default", async () => {
    await (
      await proposeExplainer({ topic: "The Pythagorean theorem" })
    ).result();

    expect(DEFAULT_MODEL).toBe("claude-opus-5-5");
    expect(chosenModels).toEqual([DEFAULT_MODEL]);
  });

  it("makes a video with the model the requester chose", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-openai-key");

    await (
      await proposeExplainer({
        topic: "The Pythagorean theorem",
        model: "gpt-6-luna",
      })
    ).result();

    expect(chosenModels).toEqual(["gpt-6-luna"]);
  });
});

describe("explainer-video", () => {
  it("narrates, animates, renders, stitches and reviews a video", async () => {
    const cartesiaMock = stubCartesia();
    const sandbox = stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));

    mockSteps(animationModel, [
      toolCallStep("renderScene", { code: BROKEN_CODE }),
      toolCallStep("submitScene", {}),
      ...workingAnimation(),
    ]);

    const task = await proposeExplainer({
      topic: "The Pythagorean theorem",
      durationSeconds: 30,
    });

    const result = await task.result();
    const [mp4, script] = result;

    expect(mp4?.type === "file" && mp4.name).toBe("explainer.mp4");
    expect(mp4?.type === "file" && (await mp4.text())).toBe(FAKE_VIDEO);

    if (script?.type !== "text")
      throw new Error("Expected a script.json artifact");

    expect(JSON.parse(script.text)).toEqual({
      title: PYTHAGORAS_SCRIPT.title,
      durationSeconds: 2 * CLIP_SECONDS,
      scenes: [
        {
          title: "Squares on the sides",
          startSeconds: 0,
          endSeconds: 2 * CLIP_SECONDS,
          beats: [
            expect.objectContaining({
              startSeconds: 0,
              endSeconds: CLIP_SECONDS,
            }),
            expect.objectContaining({
              startSeconds: CLIP_SECONDS,
              endSeconds: 2 * CLIP_SECONDS,
            }),
          ],
        },
      ],
    });

    expect(qualityReport(result)).toEqual({
      style: { styleId: DEFAULT_STYLE_ID, source: "requested", candidates: [] },
      checkpoints: [],
      scriptIssues: [],
      narration: [
        { beatId: "s1b1", wordErrorRate: 0, resynthesized: false },
        { beatId: "s1b2", wordErrorRate: 0, resynthesized: false },
      ],
      scenes: [{ sceneNumber: 1, previewNotes: [] }],
      film: expect.objectContaining({ issues: [] }),
      findings: [],
      revisedScenes: [],
    });

    const speechBodies = cartesiaMock.mock.calls.map(([, init]) =>
      speechRequest(init),
    );

    expect(speechBodies.map(({ transcript }) => transcript)).toEqual(
      PYTHAGORAS_SCRIPT.scenes[0]!.beats.map(({ narration }) => narration),
    );

    const uploadedClips = sandbox.uploadNarration.mock.calls[0]?.[1];

    expect(
      uploadedClips?.map(({ beatId, durationSeconds }) => [
        beatId,
        durationSeconds,
      ]),
    ).toEqual([
      ["s1b1", CLIP_SECONDS],
      ["s1b2", CLIP_SECONDS],
    ]);

    expect(sandbox.renders.map(({ code, profile }) => [code, profile])).toEqual(
      [
        [BROKEN_CODE, PREVIEW_RENDER],
        [WORKING_CODE, PREVIEW_RENDER],
        [WORKING_CODE, FINAL_RENDER],
      ],
    );

    const animationCalls = calls(animationModel);

    expect(toolResultText(animationCalls[1])).toContain("ShowCreation");

    expect(toolResultText(animationCalls[2])).toContain(
      "your latest render failed",
    );

    expect(toolResultText(animationCalls[3])).toContain("image/jpeg");

    expect(toolResultText(animationCalls[3])).toContain(
      "Automatic checks found no issues",
    );

    expect(sandbox.renders.map(({ style }) => style.id)).toEqual(
      Array(3).fill(DEFAULT_STYLE_ID),
    );

    expect(calls(scriptModel)).toHaveLength(1);

    const reviewPrompt = JSON.stringify(calls(reviewModel)[0]?.prompt);

    expect(reviewPrompt).toContain("image/jpeg");
    expect(reviewPrompt).toContain("One frame from the middle of each scene");
    expect(reviewPrompt).toContain("Classic dark");
    expect(sandbox.contactSheet).toHaveBeenCalledTimes(3);

    expect(sandbox.stitch).toHaveBeenCalledWith(
      expect.anything(),
      [expect.any(String)],
      false,
      expect.anything(),
    );

    expect(sandbox.inspectFilm).toHaveBeenCalledWith(
      expect.anything(),
      "explainer.mp4",
      [],
      expect.anything(),
    );

    expect(sandbox.close).toHaveBeenCalledTimes(1);
    expect(chargedCents).toBeGreaterThan(0);
  });

  it("shows each phase and each scene working, then settles them to what they did", async () => {
    stubCartesia();
    stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));
    mockSteps(animationModel, workingAnimation());

    const task = await proposeExplainer({
      topic: "The Pythagorean theorem",
      durationSeconds: 30,
    });

    const updates = watchUpdates(task);
    await task.result();

    expect(
      foldUpdates(updates).map(({ text, status, group }) => [
        text,
        status,
        group,
      ]),
    ).toEqual([
      ["Drafted the script", "completed", undefined],
      ["Recorded narration for 2 beats", "completed", undefined],
      ["Started the animation sandbox", "completed", undefined],
      ["Checked the narration", "completed", undefined],
      ["Chose the art style", "completed", undefined],
      [
        "Finished animating scene 1 of 1: Squares on the sides",
        "completed",
        "Scenes",
      ],
      [
        "Rendered scene 1 of 1 in full resolution",
        "completed",
        "Full-resolution renders",
      ],
      [
        "Stitched the scenes together and reviewed the video",
        "completed",
        undefined,
      ],
    ]);
  });

  it("revises a script that fails the lint", async () => {
    stubCartesia();
    stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));

    const wordyScript: DraftScript = {
      ...PYTHAGORAS_SCRIPT,
      scenes: PYTHAGORAS_SCRIPT.scenes.map((scene) => ({
        ...scene,
        beats: scene.beats.map((beat, index) =>
          index === 1
            ? {
                ...beat,
                onScreenText: ["The square on the longest side is biggest"],
              }
            : beat,
        ),
      })),
    };

    mockSteps(scriptModel, [
      scriptStep(wordyScript),
      scriptStep(PYTHAGORAS_SCRIPT),
    ]);

    mockSteps(animationModel, workingAnimation());

    const task = await proposeExplainer({ topic: "The Pythagorean theorem" });

    expect(qualityReport(await task.result()).scriptIssues).toEqual([]);

    const scriptCalls = calls(scriptModel);

    expect(scriptCalls).toHaveLength(2);

    expect(JSON.stringify(scriptCalls[1]?.prompt)).toContain(
      "Scene 1, beat 2: on-screen text must be at most 6 words",
    );
  });

  it("records a misheard clip again", async () => {
    const cartesiaMock = stubCartesia();
    const heard = heardNarration(PYTHAGORAS_SCRIPT);
    const sandbox = stubSandbox(heard);

    sandbox.transcribe.mockResolvedValueOnce({
      ...heard,
      s1b2: [{ word: "mumble", start: 0, end: 1 }],
    });

    mockSteps(animationModel, workingAnimation());

    const task = await proposeExplainer({ topic: "The Pythagorean theorem" });
    const report = qualityReport(await task.result());

    expect(
      report.narration.map(({ beatId, resynthesized }) => [
        beatId,
        resynthesized,
      ]),
    ).toEqual([
      ["s1b1", false],
      ["s1b2", true],
    ]);

    expect(cartesiaMock).toHaveBeenCalledTimes(3);
    expect(sandbox.uploadNarration).toHaveBeenCalledTimes(2);

    expect(sandbox.transcribe.mock.calls.map(([, beatIds]) => beatIds)).toEqual(
      [[], ["s1b2"]],
    );
  });

  it("animates a scene again when the review finds a blocking issue", async () => {
    stubCartesia();
    const sandbox = stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));
    const issue = "The label c overlaps the yellow square in beat s1b2";

    mockSteps(animationModel, [
      ...workingAnimation(),
      ...workingAnimation(REVISED_CODE),
    ]);

    mockSteps(reviewModel, [
      reviewStep({
        findings: [{ sceneNumber: 1, severity: "blocking", issue }],
      }),
      reviewStep({
        findings: [
          { sceneNumber: 1, severity: "minor", issue: "The triangle is small" },
        ],
      }),
    ]);

    const task = await proposeExplainer({ topic: "The Pythagorean theorem" });
    const report = qualityReport(await task.result());

    expect(report.revisedScenes).toEqual([1]);

    expect(report.findings).toEqual([
      {
        sceneNumber: 1,
        severity: "minor",
        source: "review",
        issue: "The triangle is small",
      },
    ]);

    expect(sandbox.renders.map(({ code, profile }) => [code, profile])).toEqual(
      [
        [WORKING_CODE, PREVIEW_RENDER],
        [WORKING_CODE, FINAL_RENDER],
        [REVISED_CODE, PREVIEW_RENDER],
        [REVISED_CODE, FINAL_RENDER],
      ],
    );

    const revisionPrompt = JSON.stringify(calls(animationModel)[2]?.prompt);

    expect(revisionPrompt).toContain(issue);
    expect(revisionPrompt).toContain(WORKING_CODE);
    expect(sandbox.stitch).toHaveBeenCalledTimes(2);
  });

  it("tries styles on the opening and builds the video on the winning take", async () => {
    stubCartesia();
    const sandbox = stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));

    const scores: StillScores = {
      scores: [
        { styleId: "chalkboard", score: 6, reason: "Legible but busy" },
        { styleId: "paper", score: 9, reason: "Warm and clear" },
      ],
    };

    mockSteps(scriptModel, [
      scriptStep(PYTHAGORAS_SCRIPT),
      textStep(
        JSON.stringify({
          candidates: [
            { styleId: "chalkboard", reason: "It's a geometry lesson" },
            { styleId: "paper", reason: "The notes ask for something warm" },
          ],
        }),
      ),
    ]);

    mockSteps(reviewModel, [textStep(JSON.stringify(scores)), reviewStep()]);
    animationModel.doGenerate = vi.fn(classNameAnimator);

    const task = await proposeExplainer({
      topic: "The Pythagorean theorem",
      style: "auto",
      styleNotes: "Warm and friendly",
    });

    const report = qualityReport(await task.result());

    expect(report.style).toEqual({
      styleId: "paper",
      source: "bake-off",
      candidates: [
        ...scores.scores,
        { styleId: DEFAULT_STYLE_ID, score: 0, reason: "Not scored" },
      ],
    });

    const renderSummary = sandbox.renders
      .toSorted((first, second) =>
        first.scene.className.localeCompare(second.scene.className),
      )
      .map(({ scene, profile, style }) => [
        scene.className,
        scene.beats.length,
        profile,
        style.id,
      ]);

    expect(renderSummary).toEqual([
      ["Scene1", 2, PREVIEW_RENDER, "paper"],
      ["Scene1", 2, FINAL_RENDER, "paper"],
      ["StyleHook1", 1, PREVIEW_RENDER, "chalkboard"],
      ["StyleHook2", 1, PREVIEW_RENDER, "paper"],
      ["StyleHook3", 1, PREVIEW_RENDER, DEFAULT_STYLE_ID],
    ]);

    expect(JSON.stringify(calls(scriptModel)[1]?.prompt)).toContain(
      "Warm and friendly",
    );

    const scoringPrompt = JSON.stringify(calls(reviewModel)[0]?.prompt);

    expect(scoringPrompt.match(/image\/jpeg/g)).toHaveLength(3);
    expect(scoringPrompt).toContain("Paper sketch Signature Traits");

    const sceneOnePrompt = calls(animationModel)
      .map(({ prompt }) => JSON.stringify(prompt))
      .find((prompt) => prompt.includes("Class name: Scene1"));

    expect(sceneOnePrompt).toContain("Starting Point");
    expect(sceneOnePrompt).toContain("class StyleHook2(NarratedScene)");
    expect(sceneOnePrompt).toContain("Art Style: Paper sketch");
  });

  it("shuts the sandbox down and fails when a scene never renders", async () => {
    stubCartesia();
    const sandbox = stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));

    animationModel.doGenerate = vi
      .fn()
      .mockResolvedValue(toolCallStep("renderScene", { code: BROKEN_CODE }));

    const task = await proposeExplainer({ topic: "The Pythagorean theorem" });

    await expect(task.result()).rejects.toThrow("never rendered successfully");
    expect(sandbox.renders).toHaveLength(MAX_ANIMATION_STEPS);
    expect(sandbox.stitch).not.toHaveBeenCalled();
    expect(sandbox.close).toHaveBeenCalledTimes(1);
  });
});

describe("checkpoints", () => {
  it("asks about the script before opening the sandbox, and revises it as asked", async () => {
    stubCartesia();
    const sandbox = stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));

    const namedScript: DraftScript = {
      ...PYTHAGORAS_SCRIPT,
      scenes: PYTHAGORAS_SCRIPT.scenes.map((scene) => ({
        ...scene,
        beats: scene.beats.map((beat, index) =>
          index === 0
            ? {
                ...beat,
                narration:
                  "Take any right triangle, as Pythagoras did, with two short legs.",
              }
            : beat,
        ),
      })),
    };

    let sandboxesOpenWhenAsked: number | undefined;

    replies = ["Mention Pythagoras by name in the first line", "approve"];

    mockSteps(scriptModel, [
      scriptStep(PYTHAGORAS_SCRIPT),
      scriptStep(namedScript),
    ]);

    mockSteps(reviewModel, [
      replyStep({
        action: "revise",
        notes: "Mention Pythagoras by name in the first line",
      }),
      replyStep({ action: "approve" }),
      reviewStep(),
    ]);

    mockSteps(animationModel, workingAnimation());

    vi.mocked(sandbox.open).mockImplementation(async () => {
      sandboxesOpenWhenAsked ??= requesterMessages.length;

      return {
        sandbox: fakeSandbox(),
        runningSince: Date.now(),
        billedSeconds: 0,
      };
    });

    const task = await proposeExplainer({
      topic: "The Pythagorean theorem",
      checkpoints: "key",
    });

    const result = await task.result();
    const report = qualityReport(result);

    expect(sandboxesOpenWhenAsked).toBe(2);
    expect(requesterMessages[0]?.text).toContain("draft script");

    expect(
      result.some(
        (item) => item.type === "text" && item.name === "script-draft.md",
      ),
    ).toBe(true);

    const scriptRevisionPrompt = JSON.stringify(calls(scriptModel)[1]?.prompt);

    expect(scriptRevisionPrompt).toContain(
      "Mention Pythagoras by name in the first line",
    );

    expect(scriptRevisionPrompt).toContain(
      PYTHAGORAS_SCRIPT.scenes[0]!.beats[0]!.narration,
    );

    expect(report.checkpoints).toEqual([
      expect.objectContaining({
        key: "script",
        round: 1,
        decision: expect.objectContaining({ action: "revise" }),
      }),
      expect.objectContaining({
        key: "script",
        round: 2,
        decision: { action: "approve" },
        reply: "approve",
      }),
    ]);

    expect(sandbox.pause).not.toHaveBeenCalled();
  });

  it("lets the requester pick another style from the bake-off, pausing the sandbox while it waits", async () => {
    stubCartesia();
    const sandbox = stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));

    replies = ["approve", "Let's go with the chalkboard one"];

    mockSteps(scriptModel, [
      scriptStep(PYTHAGORAS_SCRIPT),
      textStep(
        JSON.stringify({
          candidates: [
            { styleId: "chalkboard", reason: "It's a geometry lesson" },
            { styleId: "paper", reason: "Friendly" },
          ],
        }),
      ),
    ]);

    mockSteps(reviewModel, [
      replyStep({ action: "approve" }),
      textStep(
        JSON.stringify({
          scores: [
            { styleId: "chalkboard", score: 6, reason: "Busy" },
            { styleId: "paper", score: 9, reason: "Clear" },
          ],
        }),
      ),
      replyStep({ action: "choose", optionId: "chalkboard" }),
      reviewStep(),
    ]);

    animationModel.doGenerate = vi.fn(classNameAnimator);

    const task = await proposeExplainer({
      topic: "The Pythagorean theorem",
      style: "auto",
      checkpoints: "key",
    });

    const result = await task.result();
    const report = qualityReport(result);

    expect(report.style).toEqual(
      expect.objectContaining({ styleId: "chalkboard", source: "chosen" }),
    );

    expect(requesterMessages[1]?.text).toContain("Paper sketch looked best");

    const stills = result.filter(
      (item) => item.type === "file" && item.name.startsWith("style-"),
    );

    expect(stills).toHaveLength(3);

    const sceneOnePrompt = calls(animationModel)
      .map(({ prompt }) => JSON.stringify(prompt))
      .find((prompt) => prompt.includes("Class name: Scene1"));

    expect(sceneOnePrompt).toContain("class StyleHook1(NarratedScene)");
    expect(sceneOnePrompt).toContain("Art Style: Chalkboard");

    expect(
      sandbox.renders
        .filter(({ scene }) => scene.className === "Scene1")
        .map(({ style }) => style.id),
    ).toEqual(["chalkboard", "chalkboard"]);

    expect(sandbox.pause).toHaveBeenCalledTimes(1);
    expect(sandbox.resume).toHaveBeenCalledTimes(1);

    expect(
      report.checkpoints.map(({ key, decision }) => [key, decision.action]),
    ).toEqual([
      ["script", "approve"],
      ["style", "choose"],
    ]);
  });

  it("re-records and re-animates only what a storyboard revision touches", async () => {
    const cartesiaMock = stubCartesia();
    const sandbox = stubSandbox(heardNarration(twoScenes));

    sandbox.transcribe
      .mockResolvedValueOnce(heardNarration(twoScenes))
      .mockResolvedValue(heardNarration(revisedTwoScenes));

    replies = [
      "Looks good",
      "In scene 2, say the empty area stays exactly the same",
      "approve",
    ];

    mockSteps(scriptModel, [
      scriptStep(twoScenes),
      scriptStep(revisedTwoScenes),
    ]);

    mockSteps(reviewModel, [
      replyStep({ action: "approve" }),
      replyStep({
        action: "revise",
        notes: "In scene 2, say the empty area stays exactly the same",
        sceneNumbers: [2],
        changesNarration: true,
      }),
      replyStep({ action: "approve" }),
      reviewStep(),
    ]);

    animationModel.doGenerate = vi.fn(classNameAnimator);

    const task = await proposeExplainer({
      topic: "The Pythagorean theorem",
      checkpoints: "all",
    });

    const result = await task.result();
    const report = qualityReport(result);

    expect(report.scriptIssues).toEqual([]);

    const spoken = cartesiaMock.mock.calls.map(
      ([, init]) => speechRequest(init).transcript,
    );

    expect(spoken).toEqual([
      ...scriptBeats(toScript(twoScenes)).map(({ narration }) => narration),
      revisedTwoScenes.scenes[1]!.beats[0]!.narration,
    ]);

    expect(
      sandbox.renders.map(({ scene, profile }) => [scene.className, profile]),
    ).toEqual([
      ["Scene1", PREVIEW_RENDER],
      ["Scene2", PREVIEW_RENDER],
      ["Scene2", PREVIEW_RENDER],
      ["Scene1", FINAL_RENDER],
      ["Scene2", FINAL_RENDER],
    ]);

    expect(
      sandbox.uploadNarration.mock.calls
        .at(-1)?.[1]
        .map(({ beatId }) => beatId),
    ).toEqual(["s1b1", "s1b2", "s2b1"]);

    expect(
      result.filter(
        (item) =>
          item.type === "file" && item.name.startsWith("storyboard-scene-"),
      ),
    ).toHaveLength(2);

    expect(sandbox.pause).toHaveBeenCalledTimes(2);

    expect(report.checkpoints.map(({ key, round }) => [key, round])).toEqual([
      ["script", 1],
      ["storyboard", 1],
      ["storyboard", 2],
    ]);
  });

  it("goes on with the draft when nobody answers", async () => {
    stubCartesia();
    stubSandbox(heardNarration(PYTHAGORAS_SCRIPT));

    unansweredSends = true;
    mockSteps(animationModel, workingAnimation());

    const task = await proposeExplainer({
      topic: "The Pythagorean theorem",
      checkpoints: "key",
    });

    const report = qualityReport(await task.result());

    expect(report.checkpoints).toEqual([
      {
        key: "script",
        round: 1,
        reply: null,
        decision: { action: "approve" },
        alternatives: [],
      },
    ]);

    expect(calls(reviewModel)).toHaveLength(1);
  });
});

const stubStudioEdit = (
  edit: Partial<StudioEdit> = {},
  quality: Partial<StudioReport> = {},
) =>
  vi.spyOn(StudioServices, "editVideo").mockResolvedValue({
    storyboard: "# Storyboard",
    captions: undefined,
    quality: { followUp: false, ...quality } as StudioReport,
    ...edit,
  });

const EDITED_VIDEO: FakeFile = {
  text: "fake edited video",
  name: "edited.mp4",
  mimeType: "video/mp4",
};

const editProject = (text = "fake zip"): FakeFile => ({
  text,
  name: "edit-project.zip",
  mimeType: "application/zip",
});

const earlierEdit = async (
  studio: ReturnType<typeof stubStudioEdit>,
  delivered: FakeFile[],
  propose: () => Promise<OutgoingTask>,
) => {
  studio.mockImplementationOnce(async (_source, _input, { task }) => {
    for (const { text, name, mimeType } of delivered) {
      await task.deliver(new File([text], name, { type: mimeType }));
    }

    return {
      storyboard: "# Storyboard",
      captions: undefined,
      quality: { followUp: false } as StudioReport,
    };
  });

  const task = await propose();

  await task.result();

  return task.id;
};

describe("make-video", () => {
  const sourceVideo = {
    text: "fake source video",
    name: "launch.mp4",
    mimeType: "video/mp4",
  };

  const logo = { text: "fake png", name: "logo.png", mimeType: "image/png" };
  const badge = { text: "fake png", name: "badge.png", mimeType: "image/png" };

  const component = {
    text: "export const Graph = () => <svg />;",
    name: "DelegationGraph.tsx",
    mimeType: "text/plain",
  };

  const answer = {
    text: "# The delegation graph\nNodes are agents, edges are delegations.",
    name: "answer.md",
    mimeType: "text/markdown",
  };

  const recording = {
    text: "fake recording",
    name: "graph.webm",
    mimeType: "video/webm",
  };

  it("declines an edit with nothing to edit and no canvas to make a video on", async () => {
    const proposal = requester.propose(AGENT_NAME, "Edit my video", {
      skill: MAKE_SKILL,
      input: { instructions: "Make it shorter" },
    });

    await expect(proposal).rejects.toThrow(
      /set canvas to make a video from nothing/,
    );
  });

  it("declines a canvas sent with an explainer's project to remake", async () => {
    const proposal = proposeEdit(
      { instructions: "Animate it", canvas: { durationSeconds: 20 } },
      { text: "{}", name: "project.json", mimeType: "application/json" },
    );

    await expect(proposal).rejects.toThrow(/can't also remake/);
  });

  it("makes a video on a blank canvas, building from the code, recordings and screenshots sent with it", async () => {
    const studio = stubStudioEdit();

    await (
      await proposeEdit(
        {
          instructions: "Animate the delegation graph growing",
          canvas: { durationSeconds: 20, aspect: "9:16" },
        },
        recording,
        component,
        answer,
        logo,
      )
    ).result();

    const [source, input] = studio.mock.calls[0]!;

    expect(source.footage).toEqual({
      kind: "canvas",
      canvas: { durationSeconds: 20, aspect: "9:16" },
    });

    expect(source.references.map(({ name }) => name)).toEqual([
      "graph.webm",
      "DelegationGraph.tsx",
      "answer.md",
    ]);

    expect(source.images.map(({ name }) => name)).toEqual(["logo.png"]);
    expect(source.guidance.map(({ name }) => name)).toEqual(["answer.md"]);
    expect(source.project).toBeUndefined();
    expect(input.canvas).toEqual({ durationSeconds: 20, aspect: "9:16" });
  });

  it("sends code to build from with footage too, but never takes a video for a reference", async () => {
    const studio = stubStudioEdit();

    await (
      await proposeEdit(
        { instructions: "Add the graph" },
        sourceVideo,
        component,
        recording,
      )
    ).result();

    const [source] = studio.mock.calls[0]!;

    expect(source.footage).toMatchObject({
      kind: "video",
      video: { name: "launch.mp4" },
    });

    expect(source.references.map(({ name }) => name)).toEqual([
      "DelegationGraph.tsx",
    ]);
  });

  it("keeps the canvas of the earlier video a follow-up changes, reading only the files new to it", async () => {
    const studio = stubStudioEdit({}, { followUp: true });

    const earlier = await earlierEdit(
      studio,
      [editProject(), EDITED_VIDEO],
      () =>
        proposeEdit(
          {
            instructions: "Animate the graph",
            canvas: { durationSeconds: 20 },
          },
          component,
        ),
    );

    await (
      await proposeFollowUp(
        earlier,
        { instructions: "Slow the last edge down" },
        recording,
      )
    ).result();

    const [source, input] = studio.mock.calls.at(-1)!;

    expect(source.footage).toEqual({
      kind: "canvas",
      canvas: { durationSeconds: 20, aspect: "16:9" },
    });

    expect(source.project?.name).toBe("edit-project.zip");
    expect(source.follows?.taskId).toBe(earlier);
    expect(source.references.map(({ name }) => name)).toEqual(["graph.webm"]);
    expect(input.instructions).toBe("Slow the last edge down");
  });

  it("remakes an explainer from its project file, animating only the scene the edit touches", async () => {
    const cartesiaMock = stubCartesia();
    const sandbox = stubSandbox(heardNarration(twoScenes));

    mockSteps(scriptModel, [scriptStep(twoScenes)]);
    animationModel.doGenerate = vi.fn(classNameAnimator);

    const original = await (
      await proposeExplainer({ topic: "The Pythagorean theorem" })
    ).result();

    const projectText = await fileText(original, "project.json");
    const project: Project = JSON.parse(projectText);

    expect(
      project.scenes.map(({ sceneNumber, code }) => [sceneNumber, code]),
    ).toEqual([
      [1, "class Scene1(NarratedScene): ..."],
      [2, "class Scene2(NarratedScene): ..."],
    ]);

    expect(project.clips).toHaveLength(3);

    const sceneNotes = "Draw the big square in the accent color";

    sandbox.renders.length = 0;
    vi.mocked(sandbox.uploadNarration).mockClear();

    mockSteps(scriptModel, [
      textStep(
        JSON.stringify({
          scriptNotes: null,
          styleId: null,
          scenes: [{ sceneNumber: 2, notes: sceneNotes }],
          summary: "Recolors the big square in scene 2",
        }),
      ),
    ]);

    mockSteps(reviewModel, [reviewStep()]);
    vi.mocked(animationModel.doGenerate).mockClear();

    const edited = await (
      await proposeEdit(
        { instructions: "Make the big square stand out" },
        {
          text: projectText,
          name: "project.json",
          mimeType: "application/json",
        },
      )
    ).result();

    expect(
      edited.some(
        (item) => item.type === "file" && item.name === "explainer.mp4",
      ),
    ).toBe(true);

    expect(cartesiaMock).toHaveBeenCalledTimes(3);

    expect(
      sandbox.uploadNarration.mock.calls[0]?.[1].map(({ beatId }) => beatId),
    ).toEqual(["s1b1", "s1b2", "s2b1"]);

    expect(
      sandbox.renders.map(({ scene, profile }) => [scene.className, profile]),
    ).toEqual([
      ["Scene2", PREVIEW_RENDER],
      ["Scene1", FINAL_RENDER],
      ["Scene2", FINAL_RENDER],
    ]);

    const revisionPrompt = JSON.stringify(calls(animationModel)[0]?.prompt);

    expect(revisionPrompt).toContain(sceneNotes);
    expect(revisionPrompt).toContain("class Scene2(NarratedScene): ...");

    expect(
      JSON.parse(await fileText(edited, "project.json")).scenes,
    ).toHaveLength(2);
  });

  it("restyles every scene of the explainer a follow-up edits, from its current code", async () => {
    const cartesiaMock = stubCartesia();
    const sandbox = stubSandbox(heardNarration(twoScenes));

    mockSteps(scriptModel, [scriptStep(twoScenes)]);
    animationModel.doGenerate = vi.fn(classNameAnimator);

    const original = await proposeExplainer({
      topic: "The Pythagorean theorem",
    });

    await original.result();

    sandbox.renders.length = 0;

    mockSteps(scriptModel, [
      textStep(
        JSON.stringify({
          scriptNotes: null,
          styleId: "chalkboard",
          scenes: [],
          summary: "Moves to chalk",
        }),
      ),
    ]);

    mockSteps(reviewModel, [reviewStep()]);

    const edited = await (
      await proposeFollowUp(original.id, {
        instructions: "Make it look like a chalkboard lesson",
      })
    ).result();

    expect(cartesiaMock).toHaveBeenCalledTimes(3);

    expect(
      sandbox.renders.map(({ scene, style }) => [scene.className, style.id]),
    ).toEqual([
      ["Scene1", "chalkboard"],
      ["Scene2", "chalkboard"],
      ["Scene1", "chalkboard"],
      ["Scene2", "chalkboard"],
    ]);

    expect(JSON.parse(await fileText(edited, "project.json")).styleId).toBe(
      "chalkboard",
    );

    expect(qualityReport(edited).style).toEqual(
      expect.objectContaining({ styleId: "chalkboard", source: "requested" }),
    );
  });

  it("edits a video in the studio, with the images and documents attached to it", async () => {
    const studio = stubStudioEdit({ captions: FAKE_CAPTIONS });

    const brief = {
      text: "Use teal, and put LAUNCH behind me",
      name: "brief.md",
      mimeType: "text/markdown",
    };

    const task = await proposeEdit(
      {
        instructions: "Follow the brief",
        checkpoints: "key",
        maxDurationSeconds: 60,
        model: "claude-sonnet-5-5",
      },
      sourceVideo,
      logo,
      brief,
    );

    const result = await task.result();
    const [source, input, context] = studio.mock.calls[0]!;

    expect(source.footage).toMatchObject({
      kind: "video",
      video: { name: "launch.mp4" },
    });

    expect(source.images.map(({ name }) => name)).toEqual(["logo.png"]);
    expect(source.guidance.map(({ name }) => name)).toEqual(["brief.md"]);
    expect(source.project).toBeUndefined();

    expect(input).toEqual({
      instructions: "Follow the brief",
      checkpoints: "key",
      maxDurationSeconds: 60,
      model: "claude-sonnet-5-5",
    });

    expect(context.models.script).toBe(scriptModel);
    expect(chosenModels).toEqual(["claude-sonnet-5-5"]);

    expect(result.map(({ name }) => name)).toEqual([
      "storyboard.md",
      "captions.srt",
      "qc.json",
    ]);

    expect(textArtifact(result, "storyboard.md")).toBe("# Storyboard");
    expect(textArtifact(result, "captions.srt")).toBe(FAKE_CAPTIONS);

    expect(JSON.parse(textArtifact(result, "qc.json"))).toEqual({
      followUp: false,
    });
  });

  it("leaves out the captions of an edit that wrote none, and ignores an input the skill no longer takes", async () => {
    const studio = stubStudioEdit();

    const result = await (
      await proposeEdit(
        { instructions: "Skip the setup", engine: "plan" },
        sourceVideo,
      )
    ).result();

    expect(studio.mock.calls[0]![1]).toEqual({
      instructions: "Skip the setup",
      checkpoints: "none",
      model: DEFAULT_MODEL,
    });

    expect(result.map(({ name }) => name)).toEqual([
      "storyboard.md",
      "qc.json",
    ]);
  });

  it("changes the project an earlier edit delivered on a follow-up that attaches only what's new", async () => {
    const studio = stubStudioEdit({}, { followUp: true });

    const earlier = await earlierEdit(
      studio,
      [editProject(), EDITED_VIDEO],
      () =>
        proposeEdit(
          { instructions: "Skip the setup" },
          sourceVideo,
          { text: "fake pdf", name: "brief.pdf", mimeType: "application/pdf" },
          logo,
        ),
    );

    const proposal = await proposeFollowUp(
      earlier,
      { instructions: "Make the title larger" },
      { text: "Use teal", name: "notes.md", mimeType: "text/markdown" },
    );

    const result = await proposal.result();
    const [source, input] = studio.mock.calls.at(-1)!;

    expect(source.footage).toMatchObject({
      kind: "video",
      video: { name: "launch.mp4" },
    });

    expect(source.project?.name).toBe("edit-project.zip");
    expect(source.follows?.video?.name).toBe("edited.mp4");
    expect(source.guidance.map(({ name }) => name)).toEqual(["notes.md"]);
    expect(source.images).toEqual([]);
    expect(input.instructions).toBe("Make the title larger");

    expect(JSON.parse(textArtifact(result, "qc.json"))).toEqual({
      followUp: true,
    });

    expect(taskUpdates.join("\n")).not.toContain(
      "didn't come with this follow-up",
    );
  });

  it("follows up on an edit delivered as clips with its project and footage, and no edited video to put back", async () => {
    const studio = stubStudioEdit({}, { followUp: true });

    const earlier = await earlierEdit(
      studio,
      [
        { text: "fake clip", name: "clip-teaser.mp4", mimeType: "video/mp4" },
        editProject(),
      ],
      () => proposeEdit({ instructions: "Cut a teaser" }, sourceVideo),
    );

    await (
      await proposeFollowUp(earlier, { instructions: "Make it shorter" })
    ).result();

    const [source] = studio.mock.calls.at(-1)!;

    expect(source.footage).toMatchObject({
      kind: "video",
      video: { name: "launch.mp4" },
    });

    expect(source.project?.name).toBe("edit-project.zip");
    expect(source.follows).toEqual({ taskId: earlier, video: undefined });
  });

  it("changes a project attached with the video it was edited from, without a task to follow up on", async () => {
    const studio = stubStudioEdit({}, { followUp: true });

    await (
      await proposeEdit(
        { instructions: "Make the title larger" },
        sourceVideo,
        {
          text: "fake zip",
          name: "edit-project.zip",
          mimeType: "application/zip",
        },
        badge,
      )
    ).result();

    const [source] = studio.mock.calls[0]!;

    expect(source.footage).toMatchObject({
      kind: "video",
      video: { name: "launch.mp4" },
    });

    expect(source.project?.name).toBe("edit-project.zip");
    expect(source.follows).toBeUndefined();
    expect(source.images.map(({ name }) => name)).toEqual(["badge.png"]);
  });

  it("says so and starts the edit over when the earlier edit's project didn't come with a follow-up", async () => {
    const studio = stubStudioEdit();

    const earlier = await earlierEdit(studio, [EDITED_VIDEO], () =>
      proposeEdit({ instructions: "Skip the setup" }, sourceVideo, logo),
    );

    await (
      await proposeFollowUp(
        earlier,
        { instructions: "Make the colors pop" },
        badge,
      )
    ).result();

    const [source] = studio.mock.calls.at(-1)!;

    expect(source.footage).toMatchObject({
      kind: "video",
      video: { name: "launch.mp4" },
    });

    expect(source.project).toBeUndefined();

    expect(source.images.map(({ name }) => name)).toEqual([
      "logo.png",
      "badge.png",
    ]);

    expect(taskUpdates).toContain(
      "The earlier edit's edit-project.zip didn't come with this follow-up, so the edit starts over",
    );
  });

  it("asks for the project again when an explainer's project.json didn't come with a follow-up", async () => {
    stubSandbox({});

    const earlier = await earlierEdit(
      stubStudioEdit(),
      [{ text: "fake video", name: "explainer.mp4", mimeType: "video/mp4" }],
      () => proposeEdit({ instructions: "Skip the setup" }, sourceVideo),
    );

    trimmedRecap = recap({
      id: earlier,
      skill: EXPLAINER_SKILL,
      input: { topic: "The Pythagorean theorem" },
      artifacts: [remoteFile("explainer.mp4", "video/mp4", "fake video")],
    });

    const task = await proposeFollowUp(earlier, {
      instructions: "Make it look like a chalkboard lesson",
    });

    await expect(task.result()).rejects.toThrow(
      "so attach the file to edit again",
    );
  });

  it("recalls the chain's earlier tasks for the video, and changes the project the last of them delivered", async () => {
    const studio = stubStudioEdit({}, { followUp: true });

    const first = await earlierEdit(
      studio,
      [editProject("the first project"), EDITED_VIDEO],
      () => proposeEdit({ instructions: "Skip the setup" }, sourceVideo, logo),
    );

    const second = await earlierEdit(
      studio,
      [editProject("the second project"), EDITED_VIDEO],
      () => proposeFollowUp(first, { instructions: "Add a title" }),
    );

    await (
      await proposeFollowUp(
        second,
        { instructions: "Add our badge too" },
        badge,
      )
    ).result();

    const [source] = studio.mock.calls.at(-1)!;

    expect(source.footage).toMatchObject({
      kind: "video",
      video: { name: "launch.mp4" },
    });

    expect(await source.project?.text()).toBe("the second project");
    expect(source.follows?.taskId).toBe(second);
    expect(source.follows?.video?.name).toBe("edited.mp4");
    expect(source.images.map(({ name }) => name)).toEqual(["badge.png"]);
  });
});
