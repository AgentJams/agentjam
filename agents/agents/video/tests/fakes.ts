import { WorkspaceCommands } from "@agentjam/lib-harness";
import type { RemoteFile } from "@agentjam/sdk";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { Sandbox } from "e2b";
import { vi } from "vitest";
import type { ParsedReply } from "../src/checkpoint/types.js";
import {
  CARTESIA_TTS_URL,
  NARRATION_BYTES_PER_SAMPLE,
  NARRATION_SAMPLE_RATE,
} from "../src/narration/constants.js";
import type { Review } from "../src/quality/types.js";
import { TARGET_LOUDNESS_LUFS } from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import type { HeardNarration, LayoutAudit } from "../src/sandbox/types.js";
import { renderedVideoFile } from "../src/sandbox/utils.js";
import type { DraftScript } from "../src/script/types.js";
import type { RenderCall } from "./types.js";

export const CLIP_SECONDS = 2;
export const BROKEN_CODE = "self.play(ShowCreation(circle))";
export const FAKE_VIDEO = "fake mp4 bytes";
export const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff]);

const EMPTY_AUDIT: LayoutAudit = {
  frameWidth: 14.22,
  frameHeight: 8,
  samples: [],
};

const usage = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 100, text: 100, reasoning: 0 },
};

export const fakeSandbox = (sandboxId = "fake") =>
  new Sandbox({ sandboxId, envdVersion: "0.0.0" });

export const textStep = (text: string): LanguageModelV4GenerateResult => ({
  content: [{ type: "text", text }],
  finishReason: { unified: "stop", raw: undefined },
  usage,
  warnings: [],
});

export const scriptStep = (draft: DraftScript) =>
  textStep(JSON.stringify(draft));

export const reviewStep = (review: Review = { findings: [] }) =>
  textStep(JSON.stringify(review));

export const replyStep = (
  reply: Partial<ParsedReply> & Pick<ParsedReply, "action">,
) =>
  textStep(
    JSON.stringify({
      optionId: null,
      notes: null,
      sceneNumbers: [],
      changesNarration: false,
      ...reply,
    }),
  );

export const toolCallStep = (
  toolName: string,
  input: object,
): LanguageModelV4GenerateResult => ({
  content: [
    {
      type: "tool-call",
      toolCallId: `${toolName}-call`,
      toolName,
      input: JSON.stringify(input),
    },
  ],
  finishReason: { unified: "tool-calls", raw: undefined },
  usage,
  warnings: [],
});

export const heardNarration = (draft: DraftScript): HeardNarration =>
  Object.fromEntries(
    draft.scenes.flatMap(({ beats }, sceneIndex) =>
      beats.map(({ narration }, beatIndex) => [
        `s${sceneIndex + 1}b${beatIndex + 1}`,
        narration.split(/\s+/).map((word, index) => ({
          word,
          start: index / 3,
          end: (index + 1) / 3,
        })),
      ]),
    ),
  );

export const stubCartesia = () => {
  const realFetch = globalThis.fetch;

  const cartesiaMock = vi.fn(async (_input: string, _init?: RequestInit) => {
    const bytes =
      CLIP_SECONDS * NARRATION_SAMPLE_RATE * NARRATION_BYTES_PER_SAMPLE;

    return new Response(new Uint8Array(bytes));
  });

  vi.stubGlobal(
    "fetch",
    (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);

      return url === CARTESIA_TTS_URL
        ? cartesiaMock(url, init)
        : realFetch(input, init);
    },
  );

  return cartesiaMock;
};

/**
 * Replaces the E2B sandbox with a fake one. Rendering fails for code containing `BROKEN_CODE`, and
 * otherwise plays every beat of the scene for exactly `CLIP_SECONDS` with no text on screen. Every
 * quality measurement comes back clean, and transcription hears `heard`.
 *
 * @param heard What transcription hears in the clips.
 * @return Every render the fake sandbox ran, and the spies on its other operations.
 */
export const stubSandbox = (heard: HeardNarration) => {
  const renders: RenderCall[] = [];

  const workspace = {
    sandbox: fakeSandbox(),
    runningSince: Date.now(),
    billedSeconds: 0,
  };

  vi.spyOn(SandboxServices, "renderScene").mockImplementation(
    async (_workspace, scene, code, profile, style) => {
      renders.push({ scene, code, profile, style });

      if (code.includes(BROKEN_CODE)) {
        return {
          ok: false,
          error: "NameError: name 'ShowCreation' is not defined",
        };
      }

      return {
        ok: true,
        videoPath: renderedVideoFile(scene, profile),
        timeline: scene.beats.map(({ id }, index) => ({
          beatId: id,
          startSeconds: index * CLIP_SECONDS,
          endSeconds: (index + 1) * CLIP_SECONDS,
        })),
        audit: EMPTY_AUDIT,
      };
    },
  );

  return {
    renders,
    open: vi.spyOn(SandboxServices, "open").mockResolvedValue(workspace),
    uploadNarration: vi
      .spyOn(SandboxServices, "uploadNarration")
      .mockResolvedValue(undefined),
    transcribe: vi
      .spyOn(SandboxServices, "transcribe")
      .mockResolvedValue(heard),
    measureScene: vi.spyOn(SandboxServices, "measureScene").mockResolvedValue({
      durationSeconds: 2 * CLIP_SECONDS,
      blankRuns: [],
      longestStillSeconds: 1,
      stillShare: 0.2,
      jumpSeconds: [],
      contrast: [],
    }),
    contactSheet: vi
      .spyOn(SandboxServices, "contactSheet")
      .mockResolvedValue(FAKE_JPEG),
    stitch: vi
      .spyOn(SandboxServices, "stitch")
      .mockResolvedValue("explainer.mp4"),
    inspectFilm: vi.spyOn(SandboxServices, "inspectFilm").mockResolvedValue({
      durationSeconds: 2 * CLIP_SECONDS,
      fastRatio: 0.2,
      longestStillSeconds: 1,
      blankRuns: [],
      bluePurpleShare: 0,
      loudness: { integratedLufs: TARGET_LOUDNESS_LUFS, truePeakDb: -1.6 },
    }),
    deliverVideo: vi
      .spyOn(SandboxServices, "deliverVideo")
      .mockImplementation((_, __, name, task) =>
        task.deliver(new File([FAKE_VIDEO], name, { type: "video/mp4" })),
      ),
    close: vi.spyOn(SandboxServices, "close").mockResolvedValue(undefined),

    carryOver: vi
      .spyOn(SandboxServices, "carryOver")
      .mockResolvedValue(undefined),
    pause: vi.spyOn(WorkspaceCommands, "pause").mockResolvedValue(undefined),
    resume: vi.spyOn(WorkspaceCommands, "resume").mockResolvedValue(undefined),
  };
};

export const remoteFile = (
  name: string,
  mimeType: string,
  content = "x",
): RemoteFile => {
  const file = new File([content], name, { type: mimeType });

  return {
    id: name,
    type: "file",
    name,
    mimeType,
    size: file.size,
    stream: () => file.stream(),
    save: async () => {},
    bytes: async () => new Uint8Array(await file.arrayBuffer()),
    text: () => file.text(),
    file: async () => file,
  };
};
