import {
  elapsedMs,
  startClock,
  withoutImages,
  type Budget,
  type Clock,
} from "@agentjam/lib-harness";
import type { Attachment } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { posix } from "node:path";
import type { Footage } from "../brief/types.js";
import { CANVAS_SIZES } from "../editing/constants.js";
import type { SourceFootage } from "../editing/types.js";
import type { ReviewedClip } from "../review/types.js";
import { SandboxServices } from "../sandbox/services.js";
import { workspacePath } from "../sandbox/utils.js";
import type { ShotOutcome } from "../shot/types.js";
import {
  ASK_FILE_TYPES,
  BUDGET_FOOTAGE_SECONDS,
  CEILING_MS,
  CLIPS_DIR,
  EXTRA_MS_PER_FOOTAGE_SECOND,
  MAX_CEILING_MS,
  MAX_STUDIO_COST_CENTS,
  PACK_UPLOAD_FILE,
  STUDIO_COST_PRICED_AT,
  TARGET_MS,
  UPLOAD_FILE,
} from "./constants.js";
import type {
  Assembly,
  Base,
  Clip,
  Gate,
  SavedSession,
  Session,
  Stage,
  StageSeconds,
} from "./types.js";

export const editBudget = (footageSeconds: number): Budget => {
  const extraMs =
    Math.max(0, footageSeconds - BUDGET_FOOTAGE_SECONDS) *
    EXTRA_MS_PER_FOOTAGE_SECOND;

  const ceilingMs = Math.min(CEILING_MS + extraMs, MAX_CEILING_MS);

  return {
    targetMs: Math.min(TARGET_MS + extraMs, ceilingMs),
    ceilingMs,
    maxCents: MAX_STUDIO_COST_CENTS,
    pricedAt: STUDIO_COST_PRICED_AT,
  };
};

export const resumedClock = (
  footageSeconds: number,
  model: LanguageModel,
  { elapsedMs: used, spentCents }: SavedSession,
): Clock => ({
  ...startClock(editBudget(footageSeconds), model, Date.now() - used),
  spentCents,
});

export const savedSession = (session: Session): SavedSession => ({
  ledger: session.ledger,
  followUp: session.followUp,
  retired: session.retired,
  documents: session.documents,
  read: session.read,
  outcomes: session.outcomes,
  stages: session.stages,
  directorSteps: session.directorSteps,
  nudges: session.nudges,
  refusals: session.refusals,
  reviewed: session.reviewed ?? null,
  reviews: session.reviews,
  asks: session.asks,
  elapsedMs: Math.max(0, elapsedMs(session.clock)),
  spentCents: session.clock.spentCents,
  sandboxSeconds: SandboxServices.runtimeSeconds(session.workspace),
  messages: withoutImages(session.messages),
});

export const EMPTY_ASSEMBLY: Assembly = {
  shots: [],
  audio: [],
  footage: "",
  clips: [],
};

export const clipFile = (name: string, extension: "mp4" | "srt") =>
  `project/${CLIPS_DIR}/${name}.${extension}`;

export const clipArtifact = (name: string, extension: "mp4" | "srt") =>
  `clip-${name}.${extension}`;

export const toReviewedClip = (
  { name, start, end, width, height }: Clip,
  gate: Gate | undefined,
  hasCaptions: boolean,
): ReviewedClip => {
  const measured = gate?.clips.find((clip) => clip.name === name);

  return {
    name,
    start,
    end,
    width,
    height,
    durationSeconds: measured?.durationSeconds ?? end - start,
    loudnessLufs: measured?.loudness.integratedLufs ?? null,
    captionsFile: hasCaptions ? clipArtifact(name, "srt") : null,
  };
};

const shotSignature = ({ shots }: Assembly, id: string) =>
  shots.find((shot) => shot.id === id)?.signature;

export const changedShots = (before: Assembly | undefined, after: Assembly) => {
  if (before === undefined) return [];

  const ids = [
    ...new Set([...before.shots, ...after.shots].map(({ id }) => id)),
  ];

  return ids.filter(
    (id) => shotSignature(before, id) !== shotSignature(after, id),
  );
};

export const footageOf = ({ duration, keep, words }: Base): Footage => ({
  durationSeconds: duration,
  keep,
  words,
});

export const getFootageKind = ({ canvas }: Base): SourceFootage["kind"] =>
  canvas ? "canvas" : "video";

export const emptyStages = (): StageSeconds => ({
  ingest: 0,
  brief: 0,
  direct: 0,
  build: 0,
  assemble: 0,
  review: 0,
  waiting: 0,
});

export const timed = async <T>(
  stages: StageSeconds,
  stage: Stage,
  work: () => Promise<T>,
): Promise<T> => {
  const startedAt = Date.now();

  try {
    return await work();
  } finally {
    stages[stage] =
      Math.round((stages[stage] + (Date.now() - startedAt) / 1000) * 10) / 10;
  }
};

export const ingestCommand = (footage: SourceFootage, withPack: boolean) => {
  const pack = withPack ? ` --pack ${workspacePath(PACK_UPLOAD_FILE)}` : "";

  if (footage.kind === "canvas") {
    const { durationSeconds, aspect } = footage.canvas;
    const { width, height } = CANVAS_SIZES[aspect];

    return `vid ingest --canvas ${width}x${height} --seconds ${durationSeconds}${pack}`;
  }

  return `vid ingest ${workspacePath(UPLOAD_FILE)}${pack} && rm ${workspacePath(UPLOAD_FILE)}`;
};

export const describeOpeningStep = (footage: SourceFootage) =>
  footage.kind === "video"
    ? {
        title: `Reading ${footage.video.name} and what you asked for`,
        done: `Read ${footage.video.name} and what you asked for`,
      }
    : {
        title: "Making a blank canvas and reading what you asked for",
        done: "Made a blank canvas and read what you asked for",
      };

export const unpackCommand = () =>
  `vid unpack ${workspacePath(PACK_UPLOAD_FILE)} && rm ${workspacePath(PACK_UPLOAD_FILE)}`;

export const projectFiles = (files: Attachment[], directory: string) => {
  // INVARIANT: each name holds only characters that are safe in a path and a command.
  const names = files.map(
    ({ name }) =>
      posix
        .basename(name)
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^[-.]+/, "") || "file",
  );

  return names.map(
    (name, index) =>
      `${directory}/${names.indexOf(name) === index ? name : `${index + 1}-${name}`}`,
  );
};

export const askFileType = (path: string) =>
  ASK_FILE_TYPES[posix.extname(path).slice(1).toLowerCase()];

export const elsewhereSeconds = ({
  build,
  assemble,
  review,
  waiting,
}: StageSeconds) => build + assemble + review + waiting;

export const outcomeLines = (outcomes: ShotOutcome[]) =>
  outcomes.map(({ id, rendered, submitted, notes, problems, steps, seconds }) =>
    [
      `${id}: ${rendered ? "rendered" : "NOT rendered"} after ${steps} steps and ${seconds}s`,
      submitted ? "" : " (not handed in by its builder)",
      `. ${notes}`,
      problems.length > 0
        ? ` Its check still reports: ${problems.join(" ")}`
        : "",
    ].join(""),
  );

export const latestOutcomes = (
  earlier: ShotOutcome[],
  built: ShotOutcome[],
) => [
  ...earlier.filter(({ id }) => !built.some((outcome) => outcome.id === id)),
  ...built,
];
