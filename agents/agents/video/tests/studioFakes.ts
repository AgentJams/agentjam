import { WorkspaceCommands } from "@agentjam/lib-harness";
import { constructFakeStep } from "@agentjam/lib-testing";
import type { IncomingTask, LabeledContent } from "@agentjam/sdk";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
} from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { vi } from "vitest";
import type { Brief } from "../src/brief/types.js";
import type { EditContext } from "../src/editing/types.js";
import { DEFAULT_MODEL } from "../src/model/constants.js";
import type { CraftFinding } from "../src/review/types.js";
import { SandboxCommands } from "../src/sandbox/commands.js";
import { WORKSPACE_DIR } from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import type { CommandOutcome, Workspace } from "../src/sandbox/types.js";
import { workspacePath } from "../src/sandbox/utils.js";
import type { Base, Gate } from "../src/studio/types.js";
import { PROJECT_DIR } from "../src/toolbox/constants.js";
import {
  FAKE_JPEG,
  FAKE_VIDEO,
  fakeSandbox,
  textStep,
  toolCallStep,
} from "./fakes.js";
import type {
  FakeHandler,
  FakeStudio,
  FakeTask,
  FakeTaskOptions,
} from "./types.js";

export const STUDIO_BASE: Base = {
  duration: 12,
  width: 1920,
  height: 1080,
  fps: 30,
  hasAudio: true,
  sourceDuration: 12,
  canvas: false,
  keep: [[0, 12]],
  words: "most editors are stuck in the stone age so we built something new"
    .split(" ")
    .map((word, index) => ({
      word,
      start: index,
      end: index + 0.8,
    })),
};

export const STUDIO_BRIEF: Brief = {
  theme: {
    colors: [{ role: "accent", hex: "#ee8148", use: "" }],
    fonts: [],
    pace: null,
    tone: null,
  },
  lines: [],
  directions: [
    {
      words: "(big text behind my head: STUCK IN THE STONE AGE)",
      check: "All four words sit behind the speaker's head at once",
      anchor: {
        kind: "phrase",
        quote: "stuck in the stone age",
        start: null,
        end: null,
      },
      onScreenText: ["Stuck in the Stone Age"],
      together: true,
    },
  ],
};

export const CLEAN_GATE: Gate = {
  durationSeconds: 12,
  longestStillSeconds: 1,
  blankRuns: [],
  loudness: { integratedLufs: -14, truePeakDb: -1.6 },
  clips: [],
  problems: [],
};

export const projectPath = (path: string) => `${PROJECT_DIR}/${path}`;

/**
 * Replaces the E2B sandbox with files held in memory and commands answered by handlers, so the
 * studio's loops run without a sandbox. A command no handler matches succeeds with no output.
 *
 * @return The fake's files and the commands run in it, and `on`, which adds a handler for commands
 * matching a pattern. Handlers added later are tried first.
 */
export const stubStudio = (): FakeStudio => {
  const files = new Map<string, string | Uint8Array>();
  const commands: string[] = [];
  const handlers: { pattern: RegExp; handler: FakeHandler }[] = [];

  const workspace: Workspace = {
    sandbox: fakeSandbox(),
    runningSince: Date.now(),
    billedSeconds: 0,
  };

  const execute = async (command: string): Promise<CommandOutcome> => {
    commands.push(command);

    const matched = handlers.find(({ pattern }) => pattern.test(command));

    return {
      exitCode: 0,
      output: "",
      ...(matched ? await matched.handler(command) : {}),
    };
  };

  vi.spyOn(SandboxCommands, "write").mockImplementation(
    async (_sandbox, written) => {
      written.forEach(({ path, data }) =>
        files.set(
          path,
          typeof data === "string" || data instanceof Uint8Array
            ? data
            : "<stream>",
        ),
      );
    },
  );

  vi.spyOn(WorkspaceCommands, "write").mockImplementation(
    async (_sandbox, written) => {
      for (const { path, data } of written) {
        const bytes = await new Response(data as BodyInit).arrayBuffer();

        files.set(path, new Uint8Array(bytes));
      }
    },
  );

  vi.spyOn(WorkspaceCommands, "listFiles").mockImplementation(
    async (_sandbox, directory) =>
      [...files]
        .filter(([path]) => path.startsWith(`${directory}/`))
        .map(([path, data]) => ({ path, bytes: data.length })),
  );

  vi.spyOn(WorkspaceCommands, "readStream").mockImplementation(
    async (_sandbox, path) => new Response(files.get(path) as BodyInit).body!,
  );

  vi.spyOn(WorkspaceCommands, "size").mockImplementation(
    async (_sandbox, path) => files.get(path)?.length ?? 0,
  );

  vi.spyOn(WorkspaceCommands, "remove").mockImplementation(
    async (_sandbox, path) => {
      files.delete(path);
    },
  );

  vi.spyOn(SandboxCommands, "readText").mockImplementation(
    async (_sandbox, path) => {
      const file = files.get(path);

      if (typeof file !== "string") throw new Error(`No file at ${path}`);

      return file;
    },
  );

  vi.spyOn(SandboxCommands, "readBytes").mockImplementation(
    async (_sandbox, path) => {
      const file = files.get(path);

      if (!(file instanceof Uint8Array)) throw new Error(`No file at ${path}`);

      return file;
    },
  );

  vi.spyOn(SandboxCommands, "rename").mockImplementation(
    async (_sandbox, from, to) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
  );

  vi.spyOn(SandboxCommands, "remove").mockImplementation(
    async (_sandbox, path) => {
      files.delete(path);
    },
  );

  vi.spyOn(SandboxCommands, "exists").mockImplementation(
    async (_sandbox, path) => files.has(path),
  );

  vi.spyOn(SandboxCommands, "size").mockImplementation(
    async (_sandbox, path) => files.get(path)?.length ?? 0,
  );

  vi.spyOn(SandboxCommands, "shell").mockImplementation((_sandbox, script) =>
    execute(script),
  );

  vi.spyOn(SandboxCommands, "run").mockImplementation((_sandbox, command) =>
    execute(command),
  );

  vi.spyOn(SandboxServices, "open").mockResolvedValue(workspace);

  vi.spyOn(SandboxServices, "forTask").mockResolvedValue({
    workspace,
    origin: "opened",
  });

  vi.spyOn(SandboxServices, "release").mockImplementation(
    async (kept, task, beforeKeep) => {
      if (task.handedOver) return false;

      await beforeKeep(kept);

      return true;
    },
  );

  vi.spyOn(SandboxServices, "close").mockResolvedValue(undefined);
  vi.spyOn(SandboxServices, "uploadHelpers").mockResolvedValue(undefined);

  vi.spyOn(SandboxServices, "whilePaused").mockImplementation(
    (_workspace, _signal, work) => work(),
  );

  vi.spyOn(SandboxServices, "deliverVideo").mockImplementation(
    (_workspace, _path, name, task) =>
      task.deliver(new File([FAKE_VIDEO], name, { type: "video/mp4" })),
  );

  vi.spyOn(SandboxServices, "deliverFile").mockImplementation(
    async (_workspace, path, { name, mimeType }, task) => {
      const file = files.get(workspacePath(path));

      if (file === undefined) throw new Error(`No file at ${path}`);

      await task.deliver(
        new File(
          [typeof file === "string" ? file : Uint8Array.from(file)],
          name,
          { type: mimeType },
        ),
      );

      return file.length;
    },
  );

  return {
    files,
    commands,
    workspace,
    on: (pattern, handler) => {
      handlers.unshift({ pattern, handler });
    },
  };
};

const cutClips = ({ files }: FakeStudio) => {
  const listed = files.get(projectPath("clips.json"));

  const plan: { name: string; start: number; end: number; aspect?: string }[] =
    typeof listed === "string" ? JSON.parse(listed) : [];

  return plan.map(({ name, start, end, aspect }) => {
    files.set(projectPath(`out/clips/${name}.mp4`), FAKE_VIDEO);

    if (files.has(projectPath("out/captions.srt"))) {
      files.set(
        projectPath(`out/clips/${name}.srt`),
        "1\n00:00:00,000 --> 00:00:01,000\nmost editors\n",
      );
    }

    return {
      name,
      start,
      end,
      aspect: aspect ?? null,
      focus: "face",
      width: aspect ? 608 : 1920,
      height: 1080,
      tracked: true,
    };
  });
};

/**
 * Teaches a fake sandbox the `vid` commands an edit runs: ingest writes the base, `vid new` makes
 * each shot's files, snap makes a frame sheet, assemble writes the video, the clips clips.json lists
 * and the record of both, gate writes the measurements, and pack writes the project's archive.
 * Checks and renders succeed until a test adds
 * its own handler.
 *
 * @param studio The fake sandbox.
 * @param gate What `vid gate` measures.
 */
export const stubVid = (studio: FakeStudio, gate: Gate = CLEAN_GATE) => {
  const { files } = studio;

  studio.on(/vid ingest/, () => {
    files.set(`${WORKSPACE_DIR}/edit/base.json`, JSON.stringify(STUDIO_BASE));
  });

  studio.on(/vid new/, (command) => {
    [
      ...command.matchAll(
        /vid new (\S+) --start (\S+) --end (\S+)( --overlay)?(?: --clip (\S+))?/g,
      ),
    ].forEach(([, id, start, end, overlay, clip]) => {
      const shot = {
        id,
        start: Number(start),
        end: Number(end),
        duration: Number(end) - Number(start),
        width: 1920,
        height: 1080,
        fps: 30,
        layer: overlay || clip ? "overlay" : "full",
        matte: false,
        ...(clip ? { clip } : {}),
      };

      files.set(projectPath(`shots/${id}/shot.json`), JSON.stringify(shot));

      files.set(
        projectPath(`shots/${id}/index.html`),
        `<div id="root" data-composition-id="${id}"></div>`,
      );

      files.set(projectPath(`shots/${id}/words.json`), "[]");
    });
  });

  studio.on(/vid snap (\S+)/, (command) => {
    const sheet = `shots/${/vid snap (\S+)/.exec(command)![1]}/snaps/sheet.jpg`;

    files.set(projectPath(sheet), FAKE_JPEG);

    return { output: `view: ${sheet}` };
  });

  studio.on(/vid assemble/, () => {
    const shots = [...files.keys()]
      .filter((path) => path.endsWith("/shot.json"))
      .map((path) => ({
        ...JSON.parse(files.get(path) as string),
        signature: String(files.get(path.replace("shot.json", "index.html"))),
      }))
      .map(({ id, start, end, layer, signature, clip }) => ({
        id,
        start,
        end,
        layer,
        signature,
        clip: clip ?? null,
      }));

    const clips = cutClips(studio);

    files.set(projectPath("out/final.mp4"), FAKE_VIDEO);

    files.set(
      projectPath("out/assembly.json"),
      JSON.stringify({
        draft: false,
        seconds: 1,
        shots,
        audio: [],
        footage: "uncut",
        clips,
      }),
    );

    return { output: "Assembled out/final.mp4" };
  });

  studio.on(/vid strip/, (command) => {
    [...command.matchAll(/--output (\S+?\.jpg)/g)].forEach(([, sheet]) =>
      files.set(projectPath(sheet!), FAKE_JPEG),
    );
  });

  studio.on(/vid gate/, () => {
    files.set(projectPath("out/gate.json"), JSON.stringify(gate));

    return { exitCode: gate.problems.length === 0 ? 0 : 1 };
  });

  studio.on(/vid pack/, () => {
    files.set(projectPath("out/edit-project.zip"), "fake zip bytes");

    return { output: "Packed 12 files into out/edit-project.zip, 0.1 MB." };
  });
};

export const fakeTask = ({
  resumed = false,
  handedOver = false,
  replies = [],
}: FakeTaskOptions = {}): FakeTask => {
  const updates: string[] = [];
  const delivered: LabeledContent[] = [];
  const questions: string[] = [];

  const task = {
    id: "task-1",
    chain: { root: "task-1" },
    signal: new AbortController().signal,
    resumed,
    handedOver,
    incrementCost: vi.fn(),
    update: vi.fn(async (text: string) => {
      updates.push(text);
    }),
    step: constructFakeStep(updates),
    deliver: vi.fn(async (content: LabeledContent) => {
      delivered.push(content);
    }),
    sendWithDefault: vi.fn(
      async (text: string, _timeoutMs: number, fallback: unknown) => {
        const reply = replies[questions.push(text) - 1];

        return reply === undefined ? fallback : { text: reply };
      },
    ),
  } as unknown as IncomingTask;

  return { task, updates, delivered, questions };
};

export const promptText = ({ prompt }: LanguageModelV4CallOptions) =>
  JSON.stringify(prompt);

export const reviewerModel = (
  rounds: { fails?: Record<string, string>; craft?: CraftFinding[] }[] = [],
) => {
  let round = 0;

  return new MockLanguageModelV4({
    modelId: DEFAULT_MODEL,
    doGenerate: async (options) => {
      const { fails = {}, craft = [] } = rounds[round++] ?? {};

      const ids = [
        ...new Set(
          [
            ...promptText(options).matchAll(/\b(d\d+): the requester wrote/g),
          ].map(([, id]) => id!),
        ),
      ];

      return textStep(
        JSON.stringify({
          rows: ids.map((id) => ({
            id,
            seen: `Frames of ${id}.`,
            pass: !(id in fails),
            note: fails[id] ?? "",
          })),
          craft,
        }),
      );
    },
  });
};

export const studioContext = (
  task: IncomingTask,
  models: {
    script?: MockLanguageModelV4;
    animation?: MockLanguageModelV4;
    review?: MockLanguageModelV4;
  },
): EditContext => {
  const idle = new MockLanguageModelV4({
    modelId: DEFAULT_MODEL,
    doGenerate: [],
  });

  return {
    models: {
      script: models.script ?? idle,
      animation: models.animation ?? idle,
      review: models.review ?? reviewerModel(),
      objectOutput: "json",
    },
    task,
  };
};

export const builderModel = (
  scripts: Record<string, LanguageModelV4GenerateResult[]>,
) => {
  const taken: Record<string, number> = {};

  return new MockLanguageModelV4({
    modelId: DEFAULT_MODEL,
    doGenerate: async (options) => {
      const id = /Build the shot ([a-z0-9-]+)/.exec(promptText(options))![1]!;
      const index = taken[id] ?? 0;

      taken[id] = index + 1;

      return scripts[id]?.[index] ?? textStep("Done.");
    },
  });
};

export const directorModel = (steps: LanguageModelV4GenerateResult[]) =>
  new MockLanguageModelV4({ modelId: DEFAULT_MODEL, doGenerate: steps });

export const STUDIO_PAGE =
  '<div id="root" data-composition-id="stone-age"><h1>Stuck in the Stone Age</h1></div>';

export const briefStep = () => textStep(JSON.stringify(STUDIO_BRIEF));

export const bash = (command: string) =>
  toolCallStep("bash", { command, timeoutSeconds: null });

export const writePage = (id = "stone-age") =>
  toolCallStep("write", {
    path: `shots/${id}/index.html`,
    content: STUDIO_PAGE,
  });

export const submit = (notes = "Four words rise behind the speaker") =>
  toolCallStep("submitShot", { notes });

export const buildShots = (ids = ["stone-age"]) =>
  toolCallStep("buildShots", {
    shots: ids.map((id) => ({
      id,
      brief: "Put STUCK IN THE STONE AGE behind the speaker, a word at a time",
      directions: id === "stone-age" ? ["d1"] : [],
    })),
  });

export const finish = (unmet: { id: string; reason: string }[] = []) =>
  toolCallStep("finish", { summary: "A title behind the speaker", unmet });
