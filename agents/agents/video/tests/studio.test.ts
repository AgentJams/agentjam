import { startClock, type Skill } from "@agentjam/lib-harness";
import type { LabeledContent } from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Amendment, Ledger } from "../src/brief/types.js";
import {
  assignShots,
  briefJson,
  judgeRows,
  toLedger,
} from "../src/brief/utils.js";
import { CraftServices } from "../src/craft/services.js";
import type { EditSource } from "../src/editing/types.js";
import type { EditInput } from "../src/followUp/types.js";
import { DEFAULT_MODEL } from "../src/model/constants.js";
import { OUTPUTS_DIR, WORKSPACE_DIR } from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import { MAX_SHOT_STEPS } from "../src/shot/constants.js";
import { ShotServices } from "../src/shot/services.js";
import type { ShotContext } from "../src/shot/types.js";
import { checkCommand } from "../src/shot/utils.js";
import {
  MAX_DIRECTOR_NUDGES,
  MAX_FINISH_REFUSALS,
} from "../src/studio/constants.js";
import { StudioServices } from "../src/studio/services.js";
import { editBudget, footageOf } from "../src/studio/utils.js";
import { remoteFile, textStep, toolCallStep } from "./fakes.js";
import {
  bash,
  briefStep,
  builderModel,
  buildShots,
  CLEAN_GATE,
  directorModel,
  fakeTask,
  finish,
  projectPath,
  promptText,
  reviewerModel,
  stubStudio,
  stubVid,
  STUDIO_BASE,
  STUDIO_BRIEF,
  STUDIO_PAGE,
  studioContext,
  submit,
  writePage,
} from "./studioFakes.js";
import type { FakeStudio } from "./types.js";

const SKILLS: Skill[] = [
  {
    name: "composition-authoring",
    description: "How a shot's page is put together",
    body: "# Authoring",
    files: [],
  },
  {
    name: "editing-workflow",
    description: "The order an edit is made in",
    body: "# Workflow",
    files: [],
  },
];

const INPUT: EditInput = {
  instructions: "Make it pop",
  checkpoints: "none",
  model: "claude-opus-5-5",
};

const ledger = () =>
  toLedger("Make it pop", STUDIO_BRIEF, footageOf(STUDIO_BASE));

const shotContext = (
  studio: FakeStudio,
  animation: MockLanguageModelV4,
  elapsedMs = 0,
): ShotContext => {
  const { task } = fakeTask();

  return {
    ...studioContext(task, { animation }),
    workspace: studio.workspace,
    clock: startClock(
      editBudget(STUDIO_BASE.duration),
      animation,
      Date.now() - elapsedMs,
    ),
    skills: SKILLS,
    read: [],
    ledger: ledger(),
  };
};

const makeShot = (studio: FakeStudio, id = "stone-age", layer = "full") => {
  studio.files.set(
    projectPath(`shots/${id}/shot.json`),
    JSON.stringify({
      id,
      start: 3,
      end: 8,
      duration: 5,
      width: 1920,
      height: 1080,
      fps: 30,
      layer,
      matte: layer === "full",
    }),
  );

  studio.files.set(
    projectPath(`shots/${id}/index.html`),
    "<main>starter</main>",
  );

  studio.files.set(
    projectPath(`shots/${id}/words.json`),
    '[{"word": "stuck", "start": 0}]',
  );

  studio.files.set(projectPath("tokens.css"), ":root { --accent: #ee8148; }");
};

const source = (): EditSource => ({
  footage: { kind: "video", video: remoteFile("launch.mp4", "video/mp4") },
  images: [],
  guidance: [],
  references: [],
  project: undefined,
  follows: undefined,
});

const OUTRO = {
  words: "end on the AgentJam logo",
  check: "The AgentJam logo closes the video",
  anchor: { kind: "time" as const, quote: null, start: 9, end: 12 },
  onScreenText: [],
  together: false,
};

const CLIPS = [
  { name: "teaser", start: 2, end: 9, aspect: "9:16" },
  { name: "recap", start: 6, end: 12 },
];

const CAPTIONS = "1\n00:00:02,000 --> 00:00:03,000\nare stuck\n";

const deliveredNames = (delivered: LabeledContent[]) =>
  delivered.map((content) =>
    content instanceof File ? content.name : content.options.key,
  );

const amendStep = (amendment: Partial<Amendment> = {}) =>
  textStep(
    JSON.stringify({
      theme: { colors: [], fonts: [], pace: null, tone: null },
      lines: [],
      directions: [],
      retired: [],
      ...amendment,
    }),
  );

const ask = (files = ["storyboard.md"]) =>
  toolCallStep("ask", {
    question: "Here is the plan. Shall I build it?",
    files,
  });

const followUp = (): EditSource => ({
  ...source(),
  images: [remoteFile("Our Logo (final).png", "image/png")],
  project: remoteFile("edit-project.zip", "application/zip"),
  follows: { taskId: "earlier-edit", video: undefined },
});

const stubEarlierProject = (studio: FakeStudio, withBrief = true) => {
  const earlier = judgeRows(
    assignShots(ledger(), [{ id: "stone-age", directions: ["d1"] }]),
    [{ id: "d1", pass: true, note: "All four words sit behind the speaker." }],
  );

  studio.on(/vid unpack/, () => {
    putEarlierProject(studio, withBrief ? earlier : undefined);

    return {
      output:
        "Unpacked 14 files. The base runs 12.00 s, with 1 shots in place.",
    };
  });
};

const putEarlierProject = (studio: FakeStudio, earlier: Ledger | undefined) => {
  makeShot(studio);
  studio.files.set(projectPath("tokens.css"), ":root { --accent: #123456; }");
  studio.files.set(projectPath("storyboard.md"), "# The earlier storyboard");

  if (earlier) studio.files.set(projectPath("brief.json"), briefJson(earlier));
};

beforeEach(() => {
  vi.spyOn(CraftServices, "skills").mockResolvedValue(SKILLS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ShotServices", () => {
  it("sends a failed check back to the builder, and renders once the check passes", async () => {
    const studio = stubStudio();
    let checks = 0;

    makeShot(studio);

    studio.on(/vid check/, () => {
      checks += 1;

      return checks === 1
        ? {
            exitCode: 1,
            output: "error: Expected it fully visible at any one sampled time",
          }
        : { output: "check stone-age: 0 errors" };
    });

    const model = builderModel({
      "stone-age": [
        writePage(),
        submit(),
        writePage(),
        submit("Fixed the stagger"),
      ],
    });

    const outcome = await ShotServices.build(
      {
        id: "stone-age",
        brief: "Title behind the speaker",
        directions: ["d1"],
        references: [],
      },
      shotContext(studio, model),
    );

    expect(outcome).toMatchObject({
      id: "stone-age",
      rendered: true,
      submitted: true,
      notes: "Fixed the stagger",
      problems: [],
      steps: 4,
    });

    expect(studio.commands).toEqual([
      "vid check stone-age --expect 'Stuck in the Stone Age'",
      "vid check stone-age --expect 'Stuck in the Stone Age'",
      "vid render stone-age",
    ]);

    expect(promptText(model.doGenerateCalls[2]!)).toContain("its check failed");
    expect(promptText(model.doGenerateCalls[2]!)).toContain("step 2 of 40");

    expect(studio.files.get(projectPath("shots/stone-age/index.html"))).toBe(
      STUDIO_PAGE,
    );

    expect(
      JSON.parse(
        studio.files.get(projectPath("log/shot-stone-age.json")) as string,
      ),
    ).toHaveLength(9);
  });

  it("gives the builder the brief, the requester's words, the check it must pass and the shot's files", async () => {
    const studio = stubStudio();
    const model = builderModel({ "stone-age": [submit()] });

    makeShot(studio, "stone-age", "overlay");

    await ShotServices.build(
      {
        id: "stone-age",
        brief: "Title behind the speaker",
        directions: ["d1"],
        references: [],
      },
      shotContext(studio, model),
    );

    const prompt = promptText(model.doGenerateCalls[0]!);

    expect(prompt).toContain("Title behind the speaker");

    expect(prompt).toContain(
      "(big text behind my head: STUCK IN THE STONE AGE)",
    );

    expect(prompt).toContain(
      "vid check stone-age --expect 'Stuck in the Stone Age'",
    );

    expect(prompt).toContain("<main>starter</main>");
    expect(prompt).toContain("--accent: #ee8148");
    expect(prompt).toContain("overlay: the page is rendered transparent");

    expect(prompt).toContain(
      "composition-authoring: How a shot's page is put together",
    );

    expect(model.doGenerateCalls[0]!.tools?.map(({ name }) => name)).toEqual([
      "bash",
      "write",
      "edit",
      "view",
      "readSkill",
      "submitShot",
    ]);
  });

  it("points the builder at the reference files the shot recreates", async () => {
    const studio = stubStudio();
    const model = builderModel({ "stone-age": [submit()] });

    makeShot(studio);

    await ShotServices.build(
      {
        id: "stone-age",
        brief: "The delegation graph grows",
        directions: [],
        references: ["reference/Graph.tsx", "reference/demo.webm"],
      },
      shotContext(studio, model),
    );

    const prompt = promptText(model.doGenerateCalls[0]!);

    expect(prompt).toContain("The shot recreates what these files show");
    expect(prompt).toContain("reference/Graph.tsx");
    expect(prompt).toContain("reference/demo.webm");
  });

  it("renders the page as it stands when the builder never hands it in", async () => {
    const studio = stubStudio();

    makeShot(studio);

    studio.on(/vid check/, () => ({
      exitCode: 1,
      output: "error: Colour #ff0000 isn't a token\nwarning: small text",
    }));

    const outcome = await ShotServices.build(
      { id: "stone-age", brief: "Title", directions: [], references: [] },
      shotContext(studio, builderModel({ "stone-age": [writePage()] })),
    );

    expect(outcome).toMatchObject({
      rendered: true,
      submitted: false,
      problems: ["error: Colour #ff0000 isn't a token"],
    });

    expect(outcome.notes).toContain("ran out of steps or time");
    expect(studio.commands).toContain("vid render stone-age");
  });

  it("renders a failing shot anyway once time is up, and reports a shot that was never made", async () => {
    const studio = stubStudio();

    makeShot(studio);

    studio.on(/vid check/, () => ({
      exitCode: 1,
      output: "error: Text leaves the frame",
    }));

    const late = shotContext(
      studio,
      builderModel({ "stone-age": [writePage(), submit()] }),
      40 * 60_000,
    );

    const outcome = await ShotServices.build(
      { id: "stone-age", brief: "Title", directions: [], references: [] },
      late,
    );

    const missing = await ShotServices.build(
      { id: "nowhere", brief: "Title", directions: [], references: [] },
      late,
    );

    expect(outcome).toMatchObject({
      rendered: true,
      submitted: true,
      problems: ["error: Text leaves the frame"],
    });

    expect(studio.files.get(projectPath("shots/stone-age/index.html"))).toBe(
      "<main>starter</main>",
    );

    expect(missing).toMatchObject({ rendered: false, steps: 0 });
    expect(missing.notes).toContain("Make it with vid new");
  });

  it("quotes the text a check expects for the shell", () => {
    const [row] = ledger().rows;

    expect(
      checkCommand("stone-age", [
        { ...row!, texts: ["Don't stop", "$(reboot)"], together: false },
      ]),
    ).toBe(
      "vid check stone-age --expect 'Don'\\''t stop' --expect '$(reboot)'",
    );

    expect(MAX_SHOT_STEPS).toBeGreaterThanOrEqual(30);
  });
});

describe("StudioServices", () => {
  it("reads the brief, directs the edit, builds shots side by side and delivers the video with its report", async () => {
    const studio = stubStudio();
    const { task, updates, delivered } = fakeTask();

    stubVid(studio);
    studio.on(/cat storyboard/, () => ({ output: "# Storyboard" }));

    const director = directorModel([
      briefStep(),
      toolCallStep("readSkill", { name: "editing-workflow", file: null }),
      toolCallStep("write", {
        path: "storyboard.md",
        content:
          "# Storyboard\n\n- stone-age 3-8s full: title behind the speaker (d1)",
      }),
      bash(
        "vid new stone-age --start 3 --end 8 --starter composition-authoring/behind-subject && vid new outro --start 9 --end 12 --overlay",
      ),
      buildShots(["stone-age", "outro"]),
      bash("vid snap stone-age --frames 6"),
      finish(),
    ]);

    const builders = builderModel({
      "stone-age": [writePage(), submit()],
      outro: [writePage("outro"), submit("A closing card")],
    });

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director, animation: builders }),
    );

    expect(edit.storyboard).toContain("stone-age 3-8s full");
    expect(edit.captions).toBeUndefined();

    expect(edit.quality).toMatchObject({
      source: {
        durationSeconds: 12,
        width: 1920,
        height: 1080,
        hasAudio: true,
      },
      summary: "A title behind the speaker",
      unmet: [],
      gate: { problems: [] },
      directions: { total: 1, met: 1 },
      reviews: [{ judged: ["d1"], failed: [], craft: [], error: null }],
      budget: {
        targetSeconds: 1200,
        ceilingSeconds: 1800,
        reachedCeiling: false,
        directorSteps: 6,
        modelCostCents: 7,
      },
      skills: ["editing-workflow"],
    });

    expect(edit.quality.ledger).toEqual([
      expect.objectContaining({
        id: "d1",
        shots: ["stone-age"],
        span: { start: 3, end: 7.8 },
        verdict: "pass",
        note: "Frames of d1.",
      }),
    ]);

    expect(
      edit.quality.shots.map(({ id, rendered, notes }) => [
        id,
        rendered,
        notes,
      ]),
    ).toEqual([
      ["stone-age", true, "Four words rise behind the speaker"],
      ["outro", true, "A closing card"],
    ]);

    expect(
      delivered.map((content) => (content instanceof File ? content.name : "")),
    ).toEqual(["edited.mp4", "edit-project.zip"]);

    expect(edit.quality.project).toEqual({ delivered: true, bytes: 14 });

    expect(
      JSON.parse(studio.files.get(projectPath("log/director.json")) as string),
    ).toHaveLength(13);

    expect(updates).toContain("Building shot stone-age");
    expect(updates).toContain("Building shot outro");

    expect(studio.commands).toContain(
      "vid check stone-age --expect 'Stuck in the Stone Age'",
    );

    expect(studio.commands).toContain("vid check outro");

    expect(studio.commands.slice(-4)).toEqual([
      "vid assemble",
      "vid gate",
      "rm -rf out/review && printf '%s\\n' 'final --from 0 --to 12 --frames 12 --output out/review/overview.jpg' " +
        "'final --from 3 --to 8 --frames 6 --output out/review/3-8.jpg' | xargs -P 6 -L 1 vid strip",
      "vid pack",
    ]);

    expect(
      JSON.parse(studio.files.get(projectPath("brief.json")) as string)
        .directions[0],
    ).toMatchObject({
      shots: ["stone-age"],
      verdict: "pass",
    });

    expect(studio.files.get(projectPath("tokens.css"))).toContain(
      "--accent: #ee8148;",
    );

    expect(studio.files.has(`${WORKSPACE_DIR}/edit/studio.json`)).toBe(false);

    expect(SandboxServices.release).toHaveBeenCalledWith(
      studio.workspace,
      task,
      expect.any(Function),
    );

    expect(SandboxServices.close).not.toHaveBeenCalled();
  });

  it("tells the director the request, the theme, the ledger and the clock", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    const director = directorModel([briefStep(), finish()]);

    await StudioServices.editVideo(
      source(),
      { ...INPUT, maxDurationSeconds: 60 },
      studioContext(task, { script: director }),
    );

    const prompt = promptText(director.doGenerateCalls[1]!);

    expect(prompt).toContain("Make it pop");
    expect(prompt).toContain("at most 60 seconds, and so may each clip");
    expect(prompt).toContain("clips.json: the clips delivered in place of");
    expect(prompt).toContain("With --clip <name>, the shot is laid over");
    expect(prompt).toContain("Colour #ee8148 as accent");
    expect(prompt).toContain("d1 [open]");
    expect(prompt).toContain("3.00-7.80s");

    expect(prompt).toContain(
      "Aim to finish within 20 minutes, and the edit stops at 30",
    );

    expect(director.doGenerateCalls[1]!.tools?.map(({ name }) => name)).toEqual(
      [
        "bash",
        "write",
        "edit",
        "view",
        "readSkill",
        "buildShots",
        "speak",
        "finish",
      ],
    );
  });

  it("refuses to finish while the video can't be assembled or its measurements find a problem", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();
    let assembles = 0;
    let gates = 0;

    stubVid(studio);

    studio.on(/vid assemble/, () => {
      assembles += 1;

      return assembles === 1
        ? {
            exitCode: 1,
            output: "These shots have no current render: stone-age (stale)",
          }
        : {};
    });

    studio.on(/vid gate/, () => {
      gates += 1;

      studio.files.set(
        projectPath("out/gate.json"),
        JSON.stringify({
          durationSeconds: 12,
          longestStillSeconds: 1,
          blankRuns: [],
          loudness: { integratedLufs: -14, truePeakDb: -1.6 },
          problems: gates === 1 ? ["The picture is blank from 3s to 5s."] : [],
        }),
      );
    });

    const director = directorModel([briefStep(), finish(), finish(), finish()]);

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director }),
    );

    expect(promptText(director.doGenerateCalls[2]!)).toContain(
      "couldn't be assembled",
    );

    expect(promptText(director.doGenerateCalls[3]!)).toContain(
      "The picture is blank from 3s to 5s.",
    );

    expect(edit.quality.gate?.problems).toEqual([]);
    expect(edit.quality.budget.directorSteps).toBe(3);
  });

  it("refuses to finish while the reviewer finds a direction unmet, and judges it again once its shot is rebuilt", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      bash("vid new stone-age --start 3 --end 8"),
      buildShots(),
      finish(),
      buildShots(),
      finish(),
    ]);

    const builders = builderModel({
      "stone-age": [
        writePage(),
        submit(),
        toolCallStep("write", {
          path: "shots/stone-age/index.html",
          content: `${STUDIO_PAGE}<!-- fixed -->`,
        }),
        submit("All four words now hold together"),
      ],
    });

    const reviewer = reviewerModel([
      {
        fails: { d1: "Only two words show at a time. Hold all four together." },
      },
    ]);

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, {
        script: director,
        animation: builders,
        review: reviewer,
      }),
    );

    const refusal = promptText(director.doGenerateCalls[4]!);

    expect(refusal).toContain("These directions are not met");

    expect(refusal).toContain(
      'd1 \\"(big text behind my head: STUCK IN THE STONE AGE)\\": Frames of d1. Only two words show at a time. Hold all four together. Its shots: stone-age',
    );

    expect(refusal).toContain("finish can be refused 2 more times");

    expect(promptText(reviewer.doGenerateCalls[0]!)).toContain(
      "(big text behind my head: STUCK IN THE STONE AGE)",
    );

    expect(promptText(reviewer.doGenerateCalls[0]!)).toContain(
      "all of it in the same frame",
    );

    expect(reviewer.doGenerateCalls).toHaveLength(2);

    expect(
      edit.quality.reviews.map(({ judged, failed }) => [judged, failed]),
    ).toEqual([
      [["d1"], ["d1"]],
      [["d1"], []],
    ]);

    expect(edit.quality.directions).toEqual({ total: 1, met: 1 });
    expect(edit.quality.stages.review).toBeGreaterThanOrEqual(0);
  });

  it("holds the first finish for a mistake the reviewer sees, but not a second, and never for taste", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    const mistake = {
      where: "4.2",
      issue:
        "The title crosses the speaker's face. Move it above the shoulders.",
      broken: true,
    };

    const taste = {
      where: "9",
      issue: "The outro could be larger.",
      broken: false,
    };

    const director = directorModel([briefStep(), finish(), finish()]);

    const reviewer = reviewerModel([
      { craft: [mistake, taste] },
      { craft: [mistake] },
    ]);

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director, review: reviewer }),
    );

    const refusal = promptText(director.doGenerateCalls[2]!);

    expect(refusal).toContain("These look like mistakes, so fix them too");
    expect(refusal).toContain("At 4.2: The title crosses the speaker's face.");
    expect(refusal).toContain("These are worth a look only if time allows");
    expect(reviewer.doGenerateCalls).toHaveLength(1);
    expect(edit.quality.reviews).toHaveLength(1);
    expect(edit.quality.budget.directorSteps).toBe(2);
  });

  it("delivers with the verdicts it has when finish has been refused as often as it may be", async () => {
    const studio = stubStudio();
    const { task, delivered } = fakeTask();

    stubVid(studio);

    const fails = { fails: { d1: "The title is in front of the speaker." } };

    const director = directorModel([
      briefStep(),
      ...Array.from({ length: MAX_FINISH_REFUSALS + 1 }, () =>
        finish([{ id: "d1", reason: "No cutout" }]),
      ),
    ]);

    const reviewer = reviewerModel(
      Array.from({ length: MAX_FINISH_REFUSALS + 1 }, () => fails),
    );

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director, review: reviewer }),
    );

    expect(
      promptText(director.doGenerateCalls[MAX_FINISH_REFUSALS + 1]!),
    ).toContain("The next finish delivers the edit as it stands.");

    expect(edit.quality.directions).toEqual({ total: 1, met: 0 });

    expect(edit.quality.ledger[0]).toMatchObject({
      verdict: "fail",
      note: "Frames of d1. The title is in front of the speaker.",
    });

    expect(edit.quality.unmet).toEqual([{ id: "d1", reason: "No cutout" }]);
    expect(delivered).toHaveLength(2);
  });

  it("delivers when the review can't run, recording why", async () => {
    const studio = stubStudio();
    const { task, delivered } = fakeTask();

    stubVid(studio);

    studio.on(/vid strip/, () => ({
      exitCode: 1,
      output: "error: There is no video at final",
    }));

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: directorModel([briefStep(), finish()]) }),
    );

    expect(edit.quality.reviews).toEqual([
      {
        judged: ["d1"],
        failed: [],
        craft: [],
        error: "No frames of the finished video could be read",
      },
    ]);

    expect(edit.quality.ledger[0]).toMatchObject({ verdict: "open" });
    expect(delivered).toHaveLength(2);
  });

  it("delivers each clip clips.json lists with its captions in place of the edited video, judged from the clips", async () => {
    const studio = stubStudio();
    const { task, delivered } = fakeTask();
    const reviewer = reviewerModel();

    stubVid(studio);
    studio.files.set(projectPath("clips.json"), JSON.stringify(CLIPS));
    studio.files.set(projectPath("out/captions.srt"), CAPTIONS);
    studio.files.set(`${OUTPUTS_DIR}/beats.csv`, "at,word\n");

    const director = directorModel([
      briefStep(),
      bash("vid new stone-age --start 3 --end 8 --clip teaser"),
      buildShots(),
      finish(),
    ]);

    const builders = builderModel({ "stone-age": [writePage(), submit()] });

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, {
        script: director,
        animation: builders,
        review: reviewer,
      }),
    );

    expect(deliveredNames(delivered)).toEqual([
      "output-beats.csv",
      "clip-teaser.mp4",
      "clip-teaser.srt",
      "clip-recap.mp4",
      "clip-recap.srt",
      "edit-project.zip",
    ]);

    expect(edit.captions).toBeUndefined();

    expect(edit.quality.clips).toMatchObject([
      { name: "teaser", start: 2, end: 9, aspect: "9:16", width: 608 },
      { name: "recap", start: 6, end: 12, aspect: null, width: 1920 },
    ]);

    expect(
      studio.commands.find((command) => command.includes("vid strip")),
    ).toBe(
      "rm -rf out/review && printf '%s\\n' " +
        "'out/clips/teaser.mp4 --from 0 --to 7 --frames 12 --output out/review/clip-teaser.jpg' " +
        "'out/clips/recap.mp4 --from 0 --to 6 --frames 12 --output out/review/clip-recap.jpg' " +
        "'out/clips/teaser.mp4 --from 1 --to 6 --frames 6 --output out/review/clip-teaser_1-6.jpg' " +
        "| xargs -P 6 -L 1 vid strip",
    );

    expect(promptText(reviewer.doGenerateCalls[0]!)).toContain(
      "Frames Of Clip teaser From 1.0s To 6.0s",
    );

    expect(promptText(reviewer.doGenerateCalls[0]!)).toContain(
      "with its captions file clip-teaser.srt",
    );
  });

  it("refuses to finish while the measurements find a problem in a clip", async () => {
    const studio = stubStudio();
    const { task, delivered } = fakeTask();
    let gates = 0;

    stubVid(studio);
    studio.files.set(projectPath("clips.json"), JSON.stringify(CLIPS));

    studio.on(/vid gate/, () => {
      gates += 1;

      studio.files.set(
        projectPath("out/gate.json"),
        JSON.stringify({
          ...CLEAN_GATE,
          clips: [{ ...CLEAN_GATE, name: "teaser", durationSeconds: 7 }],
          problems:
            gates === 1
              ? [
                  "Clip teaser: Its loudness is -21.3 LUFS, off the -14 LUFS target.",
                ]
              : [],
        }),
      );
    });

    const director = directorModel([briefStep(), finish(), finish()]);

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director }),
    );

    expect(promptText(director.doGenerateCalls[2]!)).toContain(
      "Clip teaser: Its loudness is -21.3 LUFS, off the -14 LUFS target.",
    );

    expect(edit.quality.gate?.clips).toEqual([
      {
        name: "teaser",
        durationSeconds: 7,
        longestStillSeconds: 1,
        blankRuns: [],
        loudness: { integratedLufs: -14, truePeakDb: -1.6 },
      },
    ]);

    expect(deliveredNames(delivered)).toEqual([
      "clip-teaser.mp4",
      "clip-recap.mp4",
      "edit-project.zip",
    ]);
  });

  it("refuses to build a shot for a direction the ledger doesn't have", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      toolCallStep("buildShots", {
        shots: [{ id: "stone-age", brief: "Title", directions: ["d9"] }],
      }),
      finish(),
    ]);

    await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director }),
    );

    expect(promptText(director.doGenerateCalls[2]!)).toContain(
      "the ledger has no direction d9. Its directions are d1.",
    );
  });

  it("makes the video on a blank canvas, with the files sent to build from in the project", async () => {
    const studio = stubStudio();
    const { task, updates } = fakeTask();

    stubVid(studio);

    studio.on(/vid ingest --canvas/, () => {
      studio.files.set(
        `${WORKSPACE_DIR}/edit/base.json`,
        JSON.stringify({
          ...STUDIO_BASE,
          canvas: true,
          hasAudio: false,
          words: [],
        }),
      );
    });

    const director = directorModel([
      briefStep(),
      bash("vid new stone-age --start 0 --end 4"),
      toolCallStep("buildShots", {
        shots: [
          {
            id: "stone-age",
            brief: "The graph grows",
            directions: ["d1"],
            references: ["reference/Graph.tsx"],
          },
        ],
      }),
      finish(),
    ]);

    const builders = builderModel({ "stone-age": [writePage(), submit()] });

    const edit = await StudioServices.editVideo(
      {
        ...source(),
        footage: {
          kind: "canvas",
          canvas: { durationSeconds: 12, aspect: "16:9" },
        },
        references: [remoteFile("Graph.tsx", "text/plain")],
      },
      INPUT,
      studioContext(task, { script: director, animation: builders }),
    );

    const brief = promptText(director.doGenerateCalls[0]!);
    const prompt = promptText(director.doGenerateCalls[1]!);

    expect(studio.commands).toContain(
      "vid ingest --canvas 1920x1080 --seconds 12",
    );

    expect(studio.files.has(projectPath("reference/Graph.tsx"))).toBe(true);

    expect(updates).toContain(
      "Making a blank canvas and reading what you asked for",
    );

    expect(brief).toContain("never to a phrase");
    expect(prompt).toContain("There is no footage");
    expect(prompt).toContain("now at reference/Graph.tsx");
    expect(prompt).not.toContain("transcribed from it");

    expect(promptText(builders.doGenerateCalls[0]!)).toContain(
      "reference/Graph.tsx",
    );

    expect(edit.quality.source.canvas).toBe(true);
  });

  it("copies the files to build from into reference/, numbering a repeated name and naming one left out", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    const director = directorModel([briefStep(), finish()]);

    await StudioServices.editVideo(
      {
        ...source(),
        references: [
          remoteFile("Graph.tsx", "text/plain", "export const Graph"),
          remoteFile("Graph.tsx", "text/plain", "export const Chart"),
          remoteFile("notes.md", "text/markdown", ""),
        ],
      },
      INPUT,
      studioContext(task, { script: director }),
    );

    const prompt = promptText(director.doGenerateCalls[1]!);

    expect(studio.files.has(projectPath("reference/Graph.tsx"))).toBe(true);
    expect(studio.files.has(projectPath("reference/Graph-2.tsx"))).toBe(true);
    expect(studio.files.has(projectPath("reference/notes.md"))).toBe(false);

    expect(prompt).toContain(
      "now at reference/Graph.tsx, reference/Graph-2.tsx",
    );

    expect(prompt).toContain("notes.md, which wasn't copied in. It is empty.");
  });

  it("refuses to build shots that recreate files outside the project's references", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      toolCallStep("buildShots", {
        shots: [
          {
            id: "stone-age",
            brief: "Title",
            directions: ["d1"],
            references: ["reference/missing.tsx", "../tokens.css"],
          },
        ],
      }),
      finish(),
    ]);

    await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director }),
    );

    expect(promptText(director.doGenerateCalls[2]!)).toContain(
      "Nothing was built: reference/missing.tsx, ../tokens.css isn't a file in reference/.",
    );
  });

  it("reminds a director that stops without finishing, then delivers what there is", async () => {
    const studio = stubStudio();
    const { task, delivered } = fakeTask();

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      ...Array.from({ length: MAX_DIRECTOR_NUDGES + 1 }, () =>
        textStep("I think that's everything."),
      ),
    ]);

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director }),
    );

    expect(promptText(director.doGenerateCalls[2]!)).toContain(
      "You stopped without calling finish",
    );

    expect(edit.quality.summary).toContain("ran out of steps");
    expect(studio.commands).toContain("vid assemble --skip-unrendered");
    expect(delivered).toHaveLength(2);
  });

  it("keeps the director's whole conversation when it has to be reminded to finish", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      bash("vid status"),
      textStep("I think that's everything."),
      finish(),
    ]);

    await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director }),
    );

    const reminded = promptText(director.doGenerateCalls[3]!);

    expect(reminded).toContain("Make it pop");
    expect(reminded).toContain("vid status");
    expect(reminded).toContain("I think that's everything.");
    expect(reminded).toContain("You stopped without calling finish");

    expect(
      JSON.parse(
        studio.files.get(projectPath("log/director.json")) as string,
      ).map(({ role }: { role: string }) => role),
    ).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
      "tool",
    ]);
  });

  it("saves the edit after every step, and a resumed attempt carries on from it in the same sandbox", async () => {
    const studio = stubStudio();
    const interrupted = fakeTask({ handedOver: true });
    const resumed = fakeTask({ resumed: true });

    stubVid(studio);
    vi.spyOn(SandboxServices, "carryOver").mockResolvedValue(undefined);

    vi.mocked(SandboxServices.forTask).mockImplementation(async (opened) => ({
      workspace: studio.workspace,
      origin: opened.resumed ? "reopened" : "opened",
    }));

    const steps = [
      briefStep(),
      bash("vid new stone-age --start 3 --end 8"),
      buildShots(),
    ];

    const dying = new MockLanguageModelV4({
      modelId: DEFAULT_MODEL,
      doGenerate: async () =>
        steps.shift() ?? Promise.reject(new Error("The session ended")),
    });

    const builders = builderModel({ "stone-age": [writePage(), submit()] });

    await expect(
      StudioServices.editVideo(
        source(),
        INPUT,
        studioContext(interrupted.task, { script: dying, animation: builders }),
      ),
    ).rejects.toThrow("The session ended");

    const saved = JSON.parse(
      studio.files.get(`${WORKSPACE_DIR}/edit/studio.json`) as string,
    );

    expect(saved).toMatchObject({
      directorSteps: 2,
      followUp: false,
      outcomes: [{ id: "stone-age", rendered: true }],
    });

    expect(saved.ledger.rows[0]).toMatchObject({
      id: "d1",
      shots: ["stone-age"],
    });

    const director = directorModel([finish()]);

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(resumed.task, { script: director, animation: builders }),
    );

    const prompt = promptText(director.doGenerateCalls[0]!);

    expect(prompt).toContain("vid new stone-age --start 3 --end 8");
    expect(prompt).toContain("The builders are done with 1 shot");
    expect(prompt).toContain("picked up again in the same sandbox");

    expect(
      studio.commands.filter((command) => command.startsWith("vid ingest")),
    ).toHaveLength(1);

    expect(SandboxServices.forTask).toHaveBeenCalledTimes(2);

    expect(SandboxServices.carryOver).toHaveBeenCalledWith(
      studio.workspace,
      saved.sandboxSeconds,
    );

    expect(resumed.updates).toContain(
      "Picking the edit up where the interrupted attempt left off",
    );

    expect(edit.quality.budget.directorSteps).toBe(3);
    expect(edit.quality.shots.map(({ id }) => id)).toEqual(["stone-age"]);
    expect(edit.quality.directions).toEqual({ total: 1, met: 1 });
  });

  it("starts over in the reopened sandbox when a resumed attempt finds nothing saved", async () => {
    const studio = stubStudio();
    const { task, updates } = fakeTask({ resumed: true });

    stubVid(studio);
    vi.spyOn(SandboxServices, "carryOver").mockResolvedValue(undefined);

    vi.mocked(SandboxServices.forTask).mockImplementation(async (opened) => ({
      workspace: studio.workspace,
      origin: opened.resumed ? "reopened" : "opened",
    }));

    await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: directorModel([briefStep(), finish()]) }),
    );

    expect(SandboxServices.carryOver).toHaveBeenCalledWith(studio.workspace, 0);

    expect(
      studio.commands.filter((command) => command.startsWith("vid ingest")),
    ).toHaveLength(1);

    expect(updates).not.toContain(
      "Picking the edit up where the interrupted attempt left off",
    );
  });

  it("opens the earlier edit's project on a follow-up, and holds the edit to what the follow-up adds", async () => {
    const studio = stubStudio();
    const { task, updates } = fakeTask();

    stubVid(studio);
    stubEarlierProject(studio);

    const director = directorModel([
      amendStep({ directions: [OUTRO] }),
      bash("vid new outro --start 9 --end 12 --overlay"),
      toolCallStep("buildShots", {
        shots: [
          {
            id: "outro",
            brief: "Close on the logo in media/Our-Logo-final-.png",
            directions: ["d2"],
          },
        ],
      }),
      finish(),
    ]);

    const builders = builderModel({
      outro: [writePage("outro"), submit("The logo closes the video")],
    });

    const reviewer = reviewerModel();

    const edit = await StudioServices.editVideo(
      followUp(),
      { ...INPUT, instructions: "End on our logo" },
      studioContext(task, {
        script: director,
        animation: builders,
        review: reviewer,
      }),
    );

    const amending = promptText(director.doGenerateCalls[0]!);
    const prompt = promptText(director.doGenerateCalls[1]!);

    expect(studio.commands.slice(0, 3)).toEqual([
      `vid ingest ${WORKSPACE_DIR}/uploads/source --pack ${WORKSPACE_DIR}/uploads/edit-project.zip && rm ${WORKSPACE_DIR}/uploads/source`,
      `vid unpack ${WORKSPACE_DIR}/uploads/edit-project.zip && rm ${WORKSPACE_DIR}/uploads/edit-project.zip`,
      "vid assemble --skip-unrendered",
    ]);

    expect(amending).toContain("d1 [pass]");
    expect(amending).toContain("End on our logo");

    expect(prompt).toContain(
      "follow up on an edit of this footage that was already delivered",
    );

    expect(prompt).toContain("d1 [pass]");
    expect(prompt).toContain("d2 [open]");
    expect(prompt).toContain("now at media/Our-Logo-final-.png");

    expect(studio.files.get(projectPath("media/Our-Logo-final-.png"))).toBe(
      "<stream>",
    );

    expect(studio.files.get(projectPath("tokens.css"))).toBe(
      ":root { --accent: #123456; }",
    );

    expect(
      JSON.parse(studio.files.get(projectPath("brief.json")) as string)
        .instructions,
    ).toBe("End on our logo");

    expect(updates).toContain(
      "Opened the earlier edit, with 2 directions to meet",
    );

    expect(edit.quality).toMatchObject({
      followUp: true,
      retired: [],
      directions: { total: 2, met: 2 },
      reviews: [{ judged: ["d2"], failed: [] }],
    });

    expect(
      edit.quality.ledger.map(({ id, verdict, note }) => [id, verdict, note]),
    ).toEqual([
      ["d1", "pass", "All four words sit behind the speaker."],
      ["d2", "pass", "Frames of d2."],
    ]);

    expect(edit.storyboard).toBe("# The earlier storyboard");

    expect(SandboxServices.forTask).toHaveBeenCalledWith(task, "earlier-edit");

    expect(studio.commands).toContain("vid assemble --skip-unrendered");
  });

  it("puts the earlier edit's video back beside the record of what it was assembled from, instead of assembling it again", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    const shots = [
      {
        id: "stone-age",
        start: 3,
        end: 8,
        layer: "full",
        signature: "<main>starter</main>",
      },
    ];

    stubVid(studio);
    stubEarlierProject(studio);

    studio.on(/vid unpack/, () => {
      putEarlierProject(
        studio,
        judgeRows(
          assignShots(ledger(), [{ id: "stone-age", directions: ["d1"] }]),
          [{ id: "d1", pass: true, note: "" }],
        ),
      );

      studio.files.set(
        projectPath("out/assembly.json"),
        JSON.stringify({ shots, audio: [], footage: "uncut" }),
      );
    });

    const reviewer = reviewerModel();

    const edit = await StudioServices.editVideo(
      {
        ...followUp(),
        follows: {
          taskId: "earlier-edit",
          video: remoteFile("edited.mp4", "video/mp4"),
        },
      },
      { ...INPUT, instructions: "Keep it as it is" },
      studioContext(task, {
        script: directorModel([amendStep(), finish()]),
        review: reviewer,
      }),
    );

    expect(studio.commands).not.toContain("vid assemble --skip-unrendered");

    expect(edit.quality.ledger.map(({ id, verdict }) => [id, verdict])).toEqual(
      [["d1", "pass"]],
    );

    expect(reviewer.doGenerateCalls).toHaveLength(0);
  });

  it("assembles the earlier edit again on a follow-up of clips, which leave no edited video to put back", async () => {
    const studio = stubStudio();
    const { task, delivered } = fakeTask();
    const reviewer = reviewerModel();

    stubVid(studio);

    studio.on(/vid unpack/, () => {
      putEarlierProject(
        studio,
        judgeRows(
          assignShots(ledger(), [{ id: "stone-age", directions: ["d1"] }]),
          [{ id: "d1", pass: true, note: "" }],
        ),
      );

      studio.files.set(projectPath("clips.json"), JSON.stringify(CLIPS));
    });

    const edit = await StudioServices.editVideo(
      followUp(),
      { ...INPUT, instructions: "Keep it as it is" },
      studioContext(task, {
        script: directorModel([amendStep(), finish()]),
        review: reviewer,
      }),
    );

    expect(studio.commands.slice(1, 3)).toEqual([
      `vid unpack ${WORKSPACE_DIR}/uploads/edit-project.zip && rm ${WORKSPACE_DIR}/uploads/edit-project.zip`,
      "vid assemble --skip-unrendered",
    ]);

    expect(deliveredNames(delivered)).toEqual([
      "clip-teaser.mp4",
      "clip-recap.mp4",
      "edit-project.zip",
    ]);

    expect(edit.quality.ledger.map(({ id, verdict }) => [id, verdict])).toEqual(
      [["d1", "pass"]],
    );

    expect(reviewer.doGenerateCalls).toHaveLength(0);
  });

  it("takes over the sandbox the earlier edit was kept in, without reading the footage or unpacking its project", async () => {
    const studio = stubStudio();
    const { task, updates } = fakeTask();

    const earlier = judgeRows(
      assignShots(ledger(), [{ id: "stone-age", directions: ["d1"] }]),
      [
        {
          id: "d1",
          pass: true,
          note: "All four words sit behind the speaker.",
        },
      ],
    );

    const shots = [
      {
        id: "stone-age",
        start: 3,
        end: 8,
        layer: "full",
        signature: "<main>starter</main>",
      },
    ];

    stubVid(studio);
    putEarlierProject(studio, earlier);

    studio.files.set(
      `${WORKSPACE_DIR}/edit/base.json`,
      JSON.stringify(STUDIO_BASE),
    );

    studio.files.set(
      projectPath("out/assembly.json"),
      JSON.stringify({
        draft: false,
        seconds: 1,
        shots,
        audio: [],
        footage: "uncut",
      }),
    );

    vi.mocked(SandboxServices.forTask).mockResolvedValue({
      workspace: studio.workspace,
      origin: "adopted",
    });

    const reviewer = reviewerModel();

    const edit = await StudioServices.editVideo(
      followUp(),
      { ...INPUT, instructions: "Keep it as it is" },
      studioContext(task, {
        script: directorModel([amendStep(), finish()]),
        review: reviewer,
      }),
    );

    expect(
      studio.commands.filter((command) => /vid (ingest|unpack)/.test(command)),
    ).toEqual([]);

    expect(SandboxServices.uploadHelpers).toHaveBeenCalledOnce();
    expect(updates).toContain("Opening the earlier edit where it left off");

    expect(edit.quality.ledger.map(({ id, verdict }) => [id, verdict])).toEqual(
      [["d1", "pass"]],
    );

    expect(reviewer.doGenerateCalls).toHaveLength(0);
    expect(SandboxServices.release).toHaveBeenCalledOnce();
  });

  it("drops the directions a follow-up withdraws, and tells the director to undo them", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);
    stubEarlierProject(studio);

    const director = directorModel([amendStep({ retired: ["d1"] }), finish()]);
    const reviewer = reviewerModel();

    const edit = await StudioServices.editVideo(
      followUp(),
      { ...INPUT, instructions: "Take the title out" },
      studioContext(task, { script: director, review: reviewer }),
    );

    const prompt = promptText(director.doGenerateCalls[1]!);

    expect(prompt).toContain(
      "These earlier directions were withdrawn, so undo what met them",
    );

    expect(prompt).toContain(
      'd1 \\"(big text behind my head: STUCK IN THE STONE AGE)\\"',
    );

    expect(edit.quality.retired).toEqual([
      { id: "d1", words: "(big text behind my head: STUCK IN THE STONE AGE)" },
    ]);

    expect(edit.quality.ledger).toEqual([]);
    expect(reviewer.doGenerateCalls).toHaveLength(0);
  });

  it("judges every direction again when the earlier edit's video can't be put back together", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();
    let assembles = 0;

    stubVid(studio);
    stubEarlierProject(studio);

    studio.on(/vid assemble --skip-unrendered/, () => {
      assembles += 1;

      return { exitCode: 1, output: "error: A shot's render is missing" };
    });

    const edit = await StudioServices.editVideo(
      followUp(),
      { ...INPUT, instructions: "Tighten it" },
      studioContext(task, { script: directorModel([amendStep(), finish()]) }),
    );

    expect(assembles).toBe(1);

    expect(edit.quality.reviews).toMatchObject([
      { judged: ["d1"], failed: [] },
    ]);
  });

  it("reads the request afresh when the earlier project has no ledger, and fails when the project can't be opened", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);
    stubEarlierProject(studio, false);

    const edit = await StudioServices.editVideo(
      followUp(),
      INPUT,
      studioContext(task, { script: directorModel([briefStep(), finish()]) }),
    );

    expect(edit.quality).toMatchObject({
      followUp: true,
      directions: { total: 1 },
    });

    studio.on(/vid unpack/, () => ({
      exitCode: 1,
      output: "error: This project was made from other footage",
    }));

    await expect(
      StudioServices.editVideo(
        followUp(),
        INPUT,
        studioContext(task, { script: directorModel([]) }),
      ),
    ).rejects.toThrow(
      "The earlier edit's project couldn't be opened: error: This project was made from other footage",
    );
  });

  it("asks the requester with the files it names, and reads their reply into the ledger", async () => {
    const studio = stubStudio();
    const reply = "Go ahead, and end on our logo";
    const { task, delivered, questions } = fakeTask({ replies: [reply] });

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      toolCallStep("write", { path: "storyboard.md", content: "# Storyboard" }),
      ask(),
      amendStep({ directions: [OUTRO] }),
      ask(),
      finish(),
    ]);

    const edit = await StudioServices.editVideo(
      source(),
      { ...INPUT, checkpoints: "key" },
      studioContext(task, { script: director }),
    );

    const answered = promptText(director.doGenerateCalls[4]!);

    expect(
      director.doGenerateCalls[1]!.tools?.map(({ name }) => name),
    ).toContain("ask");

    expect(promptText(director.doGenerateCalls[1]!)).toContain(
      "Asking The Requester",
    );

    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain("Here is the plan. Shall I build it?");
    expect(questions[0]).toContain("Without a reply within 10 minutes");

    expect(
      delivered.map((content) => (content instanceof File ? content.name : "")),
    ).toEqual(["storyboard.md", "edited.mp4", "edit-project.zip"]);

    expect(SandboxServices.whilePaused).toHaveBeenCalledOnce();
    expect(answered).toContain(`The requester replied: ${reply}`);

    expect(answered).toContain(
      "Their reply added these directions, which the edit is now held to",
    );

    expect(answered).toContain("d2 [open]");

    expect(promptText(director.doGenerateCalls[5]!)).toContain(
      "You have asked as often as this edit allows",
    );

    expect(promptText(director.doGenerateCalls[3]!)).toContain(
      "Here is the plan. Shall I build it?",
    );

    expect(edit.quality.asks).toEqual([
      {
        question: "Here is the plan. Shall I build it?",
        files: ["storyboard.md"],
        reply,
        added: ["d2"],
        retired: [],
      },
    ]);

    expect(edit.quality.ledger.map(({ id }) => id)).toEqual(["d1", "d2"]);

    expect(
      JSON.parse(studio.files.get(projectPath("brief.json")) as string)
        .directions,
    ).toHaveLength(2);
  });

  it("goes on as planned when the requester doesn't reply, and refuses to send what isn't the project's to send", async () => {
    const studio = stubStudio();
    const { task, delivered, questions } = fakeTask();

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      ask(["../edit/source.mp4"]),
      ask(["notes.sh"]),
      ask([]),
      finish(),
    ]);

    const edit = await StudioServices.editVideo(
      source(),
      { ...INPUT, checkpoints: "all" },
      studioContext(task, { script: director }),
    );

    expect(promptText(director.doGenerateCalls[2]!)).toContain(
      "Nothing was asked: ../edit/source.mp4 can't be sent",
    );

    expect(promptText(director.doGenerateCalls[3]!)).toContain(
      "Nothing was asked: notes.sh can't be sent",
    );

    expect(promptText(director.doGenerateCalls[4]!)).toContain(
      "The requester didn't reply within 10 minutes. Go on as you planned.",
    );

    expect(questions).toHaveLength(1);

    expect(edit.quality.asks).toEqual([
      {
        question: "Here is the plan. Shall I build it?",
        files: [],
        reply: null,
        added: [],
        retired: [],
      },
    ]);

    expect(edit.quality.stages.waiting).toBeGreaterThanOrEqual(0);
    expect(delivered).toHaveLength(2);
  });

  it("delivers what the director wrote to its outputs before the video and the project", async () => {
    const studio = stubStudio();
    const { task, delivered, updates } = fakeTask();

    stubVid(studio);

    const director = directorModel([
      briefStep(),
      toolCallStep("write", {
        path: `${OUTPUTS_DIR}/beats.csv`,
        content: "at,word\n",
      }),
      finish(),
    ]);

    await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: director }),
    );

    expect(
      delivered.map((content) =>
        content instanceof File ? content.name : content.options.key,
      ),
    ).toEqual(["output-beats.csv", "edited.mp4", "edit-project.zip"]);

    expect(updates).toContain(
      "Delivered beats.csv (1 KB) from the outputs directory.",
    );

    expect(promptText(director.doGenerateCalls[1]!)).toContain(
      `Anything you write to ${OUTPUTS_DIR}/ is delivered`,
    );
  });

  it("delivers the video without its project when the project can't be packed", async () => {
    const studio = stubStudio();
    const { task, delivered } = fakeTask();

    stubVid(studio);

    studio.on(/vid pack/, () => ({
      exitCode: 1,
      output: "error: The project is over the size a pack can hold",
    }));

    const edit = await StudioServices.editVideo(
      source(),
      INPUT,
      studioContext(task, { script: directorModel([briefStep(), finish()]) }),
    );

    expect(edit.quality.project).toEqual({
      delivered: false,
      reason: "error: The project is over the size a pack can hold",
    });

    expect(
      delivered.map((content) => (content instanceof File ? content.name : "")),
    ).toEqual(["edited.mp4"]);

    expect(SandboxServices.release).toHaveBeenCalledOnce();
  });

  it("fails when the video is too long to edit, and still releases the sandbox for a follow-up", async () => {
    const studio = stubStudio();
    const { task } = fakeTask();

    stubVid(studio);

    studio.on(/vid ingest/, () => {
      studio.files.set(
        `${WORKSPACE_DIR}/edit/base.json`,
        JSON.stringify({ ...STUDIO_BASE, sourceDuration: 900 }),
      );
    });

    await expect(
      StudioServices.editVideo(
        source(),
        INPUT,
        studioContext(task, { script: directorModel([briefStep()]) }),
      ),
    ).rejects.toThrow("over the 300s limit");

    expect(SandboxServices.release).toHaveBeenCalledWith(
      studio.workspace,
      task,
      expect.any(Function),
    );
  });
});
