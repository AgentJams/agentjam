import {
  clockNote,
  startClock,
  timeIsUp,
  type Clock,
  type Skill,
  type ToolboxContext,
  type ToolOutput,
} from "@agentjam/lib-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL } from "../src/model/constants.js";
import {
  CEILING_MS,
  MAX_CEILING_MS,
  TARGET_MS,
} from "../src/studio/constants.js";
import { editBudget } from "../src/studio/utils.js";
import { ToolboxServices } from "../src/toolbox/services.js";
import { FAKE_JPEG } from "./fakes.js";
import { projectPath, stubStudio } from "./studioFakes.js";

const toolOptions = { toolCallId: "call", messages: [], context: {} };

const SKILLS: Skill[] = [
  {
    name: "motion",
    description: "How things move",
    body: "# Motion\n\nEase out.",
    files: [
      {
        path: "references/easing.md",
        text: "# Easing\n\nexpo.out for entrances.",
      },
    ],
  },
];

const clock = (elapsedMs = 0): Clock => ({
  ...startClock(editBudget(60), DEFAULT_MODEL, Date.now() - elapsedMs),
  maxCents: 1000,
});

const context = (
  studio: ReturnType<typeof stubStudio>,
  overrides: Partial<ToolboxContext> = {},
): ToolboxContext => ({
  workspace: studio.workspace,
  signal: new AbortController().signal,
  clock: clock(),
  steps: { used: 3, max: 40 },
  skills: SKILLS,
  read: [],
  scope: undefined,
  closingTool: "finish",
  ...overrides,
});

const run = async (tool: { execute?: unknown }, input: unknown) =>
  await (
    tool.execute as (
      input: unknown,
      options: typeof toolOptions,
    ) => Promise<ToolOutput>
  )(input, toolOptions);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("toolbox tools", () => {
  it("runs a command in the project, shows the sheets it made, and ends with the clock", async () => {
    const studio = stubStudio();

    studio.files.set(projectPath("shots/opener/snaps/sheet.jpg"), FAKE_JPEG);

    studio.on(/vid snap/, () => ({
      output: "Captured 4 frames\nview: shots/opener/snaps/sheet.jpg",
    }));

    const { message, images } = await run(
      ToolboxServices.tools(context(studio)).bash,
      { command: "vid snap opener", timeoutSeconds: null },
    );

    expect(studio.commands).toEqual(["vid snap opener"]);
    expect(message).toContain("Captured 4 frames");

    expect(message).toMatch(
      /\[0:00 used, target 20:00, ceiling 30:00; step 3 of 40\]$/,
    );

    expect(images).toEqual([{ data: FAKE_JPEG, mediaType: "image/jpeg" }]);
  });

  it("reports a failed command's exit code", async () => {
    const studio = stubStudio();

    studio.on(/vid check/, () => ({
      exitCode: 1,
      output: "error: The page has no root element",
    }));

    const { message } = await run(ToolboxServices.tools(context(studio)).bash, {
      command: "vid check opener",
      timeoutSeconds: 30,
    });

    expect(message).toContain(
      "error: The page has no root element\n[exit code 1]",
    );
  });

  it("writes and edits files, holding a builder to its shot's directory", async () => {
    const studio = stubStudio();

    const tools = ToolboxServices.tools(
      context(studio, { scope: "shots/opener" }),
    );

    expect(
      (
        await run(tools.write, {
          path: "shots/opener/index.html",
          content: "<h1>Stuck</h1>\n<p>Stuck</p>",
        })
      ).message,
    ).toContain("Wrote shots/opener/index.html, 2 lines.");

    expect(
      (await run(tools.write, { path: "shots/other/index.html", content: "x" }))
        .message,
    ).toContain("outside shots/opener/");

    expect(
      (await run(tools.write, { path: "../../etc/passwd", content: "x" }))
        .message,
    ).toContain("Nothing was written");

    const edit = (oldText: string, newText: string, replaceAll = false) =>
      run(tools.edit, {
        path: "shots/opener/index.html",
        oldText,
        newText,
        replaceAll,
      });

    expect((await edit("Stuck", "Stone")).message).toContain("2 times");
    expect((await edit("Missing", "Stone")).message).toContain("isn't in");

    expect(
      (await edit("<h1>Stuck</h1>", "<h1>Stone $& Age</h1>")).message,
    ).toContain("replacing 1 place");

    expect(studio.files.get(projectPath("shots/opener/index.html"))).toBe(
      "<h1>Stone $& Age</h1>\n<p>Stuck</p>",
    );

    expect((await edit("St", "st", true)).message).toContain(
      "replacing 2 places",
    );
  });

  it("shows an image, reads a text file, and says when a file is missing", async () => {
    const studio = stubStudio();
    const tools = ToolboxServices.tools(context(studio));

    studio.files.set(projectPath("out/strips/final.jpg"), FAKE_JPEG);
    studio.files.set(projectPath("storyboard.md"), "# Storyboard");

    expect(
      (await run(tools.view, { path: "out/strips/final.jpg" })).images,
    ).toHaveLength(1);

    expect(
      (await run(tools.view, { path: "storyboard.md" })).message,
    ).toContain("# Storyboard");

    expect((await run(tools.view, { path: "missing.md" })).message).toContain(
      "doesn't exist",
    );

    expect((await run(tools.view, { path: "/etc/passwd" })).message).toContain(
      "outside the sandbox's workspace",
    );
  });

  it("reads a skill's guide and the files beside it, recording the skill as read", async () => {
    const studio = stubStudio();
    const read: string[] = [];
    const tools = ToolboxServices.tools(context(studio, { read }));

    const guide = await run(tools.readSkill, { name: "motion", file: null });

    expect(guide.message).toContain("# Motion");
    expect(guide.message).toContain("references/easing.md");

    expect(
      (
        await run(tools.readSkill, {
          name: "motion",
          file: "references/easing.md",
        })
      ).message,
    ).toContain("expo.out");

    expect(
      (
        await run(tools.readSkill, {
          name: "motion",
          file: "references/none.md",
        })
      ).message,
    ).toContain("has no file");

    expect(
      (await run(tools.readSkill, { name: "color", file: null })).message,
    ).toContain("No skill is named color");

    expect(read).toEqual(["motion"]);
  });

  it("refuses every tool once time is up, pointing at the closing tool", async () => {
    const studio = stubStudio();

    const late = context(studio, {
      clock: clock(31 * 60_000),
      closingTool: "submitShot",
    });

    const { message } = await run(ToolboxServices.tools(late).bash, {
      command: "vid status",
      timeoutSeconds: null,
    });

    expect(message).toContain("Time is up. Call submitShot now");
    expect(studio.commands).toEqual([]);
  });
});

describe("edit clock", () => {
  it("gives longer footage more time, up to the most a sandbox allows", () => {
    expect(editBudget(80)).toMatchObject({
      targetMs: TARGET_MS,
      ceilingMs: CEILING_MS,
    });

    expect(editBudget(180)).toMatchObject({
      targetMs: TARGET_MS + 240_000,
      ceilingMs: CEILING_MS + 240_000,
    });

    expect(editBudget(300).ceilingMs).toBe(CEILING_MS + 720_000);
    expect(editBudget(3000).ceilingMs).toBe(MAX_CEILING_MS);
  });

  it("says where the edit stands against its target, its ceiling and its cost", () => {
    const steps = { used: 7, max: 40 };

    expect(clockNote(clock(6 * 60_000 + 12_000), steps)).toBe(
      "[6:12 used, target 20:00, ceiling 30:00; step 7 of 40]",
    );

    expect(clockNote(clock(22 * 60_000), steps)).toContain(
      "past the target, wrap up",
    );

    expect(clockNote(clock(30 * 60_000), steps)).toContain("time is up");
    expect(timeIsUp({ ...clock(), spentCents: 1000 })).toBe(true);
    expect(timeIsUp({ ...clock(60_000), pausedMs: 0 })).toBe(false);

    expect(timeIsUp({ ...clock(31 * 60_000), pausedMs: 5 * 60_000 })).toBe(
      false,
    );
  });
});
