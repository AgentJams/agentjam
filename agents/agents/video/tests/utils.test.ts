import { describe, expect, it } from "vitest";
import type { AnimatedScene } from "../src/animation/types.js";
import {
  beatOrderProblem,
  contactFrames,
  layoutNotes,
  metricNotes,
  overrunNotes,
} from "../src/animation/utils.js";
import { asksAt, scriptTable, toDecision } from "../src/checkpoint/utils.js";
import {
  MAX_EDIT_IMAGE_BYTES,
  MAX_EDIT_IMAGES,
  MAX_REFERENCE_TEXT_BYTES,
} from "../src/editing/constants.js";
import type { SourceFootage } from "../src/editing/types.js";
import {
  editableFile,
  editDocuments,
  editImages,
  referenceFiles,
} from "../src/editing/utils.js";
import { blockingScenes, toTimedScript } from "../src/explainer/utils.js";
import { NARRATION_SAMPLE_RATE } from "../src/narration/constants.js";
import { pcmDurationSeconds, toWav, wavPcm } from "../src/narration/utils.js";
import { ProductionServices } from "../src/production/services.js";
import {
  clipKey,
  diffScripts,
  fromProject,
  scriptClips,
  toProject,
  unnarratedBeats,
} from "../src/production/utils.js";
import {
  codeIssues,
  filmIssues,
  normalizeWords,
  scriptIssues,
  wordErrorRate,
} from "../src/quality/utils.js";
import type { LayoutItem, SceneMetrics } from "../src/sandbox/types.js";
import { MAX_BEATS_PER_SCENE } from "../src/script/constants.js";
import type { DraftScript } from "../src/script/types.js";
import { toScript } from "../src/script/utils.js";
import { ingestCommand, projectFiles } from "../src/studio/utils.js";
import {
  DEFAULT_STYLE_ID,
  STYLE_IDS,
  STYLE_PACKS,
} from "../src/style/constants.js";
import {
  paletteIssues,
  pickCandidates,
  rankStills,
  requestedStyle,
} from "../src/style/utils.js";
import { remoteFile } from "./fakes.js";

const beat = (narration: string) => ({
  narration,
  visuals: "A circle",
  onScreenText: [],
});

describe("toScript", () => {
  it("numbers scenes and beats, dropping empty narration and scenes", () => {
    const script = toScript({
      title: "Circles",
      scenes: [
        { title: "Empty", visualPlan: "", beats: [beat("  ")] },
        {
          title: "Radius",
          visualPlan: "",
          beats: [beat("A radius."), beat("")],
        },
        { title: "Area", visualPlan: "", beats: [beat("Pi r squared.")] },
      ],
    });

    expect(
      script.scenes.map(({ number, className, beats }) => [
        number,
        className,
        beats.map(({ id }) => id),
      ]),
    ).toEqual([
      [1, "Scene1", ["s1b1"]],
      [2, "Scene2", ["s2b1"]],
    ]);
  });

  it("caps the beats per scene", () => {
    const beats = Array.from({ length: MAX_BEATS_PER_SCENE + 2 }, (_, index) =>
      beat(`Line ${index}.`),
    );

    const script = toScript({
      title: "Long",
      scenes: [{ title: "Long", visualPlan: "", beats }],
    });

    expect(script.scenes[0]?.beats).toHaveLength(MAX_BEATS_PER_SCENE);
  });

  it("refuses a script without narration", () => {
    expect(() => toScript({ title: "Silent", scenes: [] })).toThrow(
      "no narration",
    );
  });
});

describe("toTimedScript", () => {
  it("offsets each scene's beats by the length of the scenes before it", () => {
    const script = toScript({
      title: "Circles",
      scenes: [
        {
          title: "Radius",
          visualPlan: "",
          beats: [beat("A radius."), beat("Its length.")],
        },
        { title: "Area", visualPlan: "", beats: [beat("Pi r squared.")] },
      ],
    });

    const timed = toTimedScript(script, [
      [
        { beatId: "s1b1", startSeconds: 0, endSeconds: 2.5 },
        { beatId: "s1b2", startSeconds: 2.5, endSeconds: 4.25 },
      ],
      [{ beatId: "s2b1", startSeconds: 0, endSeconds: 3 }],
    ]);

    expect(timed.durationSeconds).toBe(7.25);

    expect(
      timed.scenes.map(({ startSeconds, endSeconds, beats }) => [
        startSeconds,
        endSeconds,
        beats.map((timedBeat) => [
          timedBeat.startSeconds,
          timedBeat.endSeconds,
        ]),
      ]),
    ).toEqual([
      [
        0,
        4.25,
        [
          [0, 2.5],
          [2.5, 4.25],
        ],
      ],
      [4.25, 7.25, [[4.25, 7.25]]],
    ]);
  });
});

describe("beat checks", () => {
  const scene = toScript({
    title: "Circles",
    scenes: [
      { title: "Radius", visualPlan: "", beats: [beat("One."), beat("Two.")] },
    ],
  }).scenes[0]!;

  it("accepts beats played once each, in order", () => {
    const timeline = [
      { beatId: "s1b1", startSeconds: 0, endSeconds: 1 },
      { beatId: "s1b2", startSeconds: 1, endSeconds: 2 },
    ];

    expect(beatOrderProblem(scene, timeline)).toBeUndefined();
  });

  it("explains skipped or reordered beats", () => {
    const timeline = [{ beatId: "s1b2", startSeconds: 0, endSeconds: 1 }];

    expect(beatOrderProblem(scene, timeline)).toContain("but it played s1b2");
  });

  it("notes beats that run well past their narration", () => {
    const timeline = [
      { beatId: "s1b1", startSeconds: 0, endSeconds: 2.2 },
      { beatId: "s1b2", startSeconds: 2.2, endSeconds: 6 },
    ];

    const durations = new Map([
      ["s1b1", 2],
      ["s1b2", 1.5],
    ]);

    expect(overrunNotes(timeline, durations)).toEqual([
      expect.stringContaining("Beat s1b2 ran 2.3s past its narration"),
    ]);
  });
});

describe("contactFrames", () => {
  it("captures the middle and end of every beat", () => {
    expect(
      contactFrames([
        { beatId: "s1b1", startSeconds: 0, endSeconds: 2 },
        { beatId: "s1b2", startSeconds: 2, endSeconds: 5 },
      ]),
    ).toEqual([
      { seconds: 1, label: "s1b1 middle" },
      { seconds: 1.9, label: "s1b1 end" },
      { seconds: 3.5, label: "s1b2 middle" },
      { seconds: 4.9, label: "s1b2 end" },
    ]);
  });
});

const lintBeats = (beats: DraftScript["scenes"][number]["beats"]) =>
  scriptIssues(
    toScript({
      title: "Circles",
      scenes: [{ title: "Radius", visualPlan: "", beats }],
    }),
  );

describe("script lint", () => {
  const goodBeat = {
    narration: "Picture a circle whose radius is exactly two units long.",
    visuals:
      "A blue circle is drawn at the center, with its radius traced in yellow",
    onScreenText: ["r = 2"],
  };

  const lintBetweenGoodBeats = (
    ...beats: DraftScript["scenes"][number]["beats"]
  ) => lintBeats([goodBeat, ...beats, goodBeat, goodBeat, goodBeat]);

  it("passes concrete, well-paced beats", () => {
    expect(lintBeats([goodBeat, goodBeat])).toEqual([]);
  });

  it("flags vague visuals and visuals that only appear", () => {
    expect(
      lintBetweenGoodBeats(
        { ...goodBeat, visuals: "A circle" },
        { ...goodBeat, visuals: "A big circle appears on the left side" },
      ),
    ).toEqual([
      expect.stringContaining("Scene 1, beat 2: its visuals are too vague"),
      expect.stringContaining(
        "Scene 1, beat 3: its visuals only say things are shown or appear",
      ),
    ]);
  });

  it("flags long text and numbers the narration never says", () => {
    expect(
      lintBetweenGoodBeats({
        ...goodBeat,
        onScreenText: ["r = 3", "A circle is the set of equidistant points"],
      }),
    ).toEqual([
      expect.stringContaining(
        "Scene 1, beat 2: on-screen text must be at most 6 words",
      ),
      expect.stringContaining(
        "Scene 1, beat 2: the screen shows 3, which the narration never says",
      ),
    ]);
  });

  it("flags more than two levels of text", () => {
    expect(
      lintBetweenGoodBeats({
        ...goodBeat,
        onScreenText: ["The radius", "Its length", "Its name", "r"],
      }),
    ).toEqual([
      expect.stringContaining("Scene 1, beat 2: it has 3 pieces of text"),
    ]);
  });

  it("flags beats too short or too long to watch", () => {
    const rambling = Array.from({ length: 25 }, () => "word").join(" ");

    expect(
      lintBetweenGoodBeats(
        { ...goodBeat, narration: "A circle.", onScreenText: [] },
        { ...goodBeat, narration: rambling, onScreenText: [] },
      ),
    ).toEqual([
      expect.stringContaining(
        "Scene 1, beat 2: its narration takes about 0.8s",
      ),
      expect.stringContaining(
        "Scene 1, beat 3: its narration takes about 10.0s",
      ),
    ]);
  });

  it("flags text cards that open, close or dominate the video", () => {
    const textCard = {
      ...goodBeat,
      onScreenText: ["Circles are everywhere around us", "Wheels and coins"],
    };

    expect(lintBeats([textCard, goodBeat, textCard])).toEqual([
      expect.stringContaining("2 of the 3 beats are mostly text"),
      expect.stringContaining("The first beat is a text card"),
      expect.stringContaining("The last beat is a text card"),
    ]);
  });
});

describe("narration accuracy", () => {
  it("writes spoken numbers as digits", () => {
    expect(
      normalizeWords(
        "Ninety degrees, twenty-one sides and three point one four",
      ),
    ).toEqual(["90", "degrees", "21", "sides", "and", "3.14"]);

    expect(
      normalizeWords("One hundred and five, then one two, 2,000 and 50%"),
    ).toEqual(["105", "then", "1", "2", "2000", "and", "50", "percent"]);
  });

  it("measures the word error rate of what was heard", () => {
    expect(
      wordErrorRate("The angle is ninety degrees.", "the angle is 90 degrees"),
    ).toBe(0);

    expect(
      wordErrorRate("Its sides are equal.", "It it's sides are equal"),
    ).toBe(0.5);

    expect(wordErrorRate("Its sides are equal.", "")).toBe(1);
  });
});

describe("code lint", () => {
  const durations = new Map([["s1b1", 3]]);

  it("passes clean code", () => {
    const code =
      'with self.beat("s1b1") as duration:\n    self.play(Create(Text("Hi", font_size=36)), run_time=2)';

    expect(codeIssues(code, durations)).toEqual([]);
  });

  it("flags ManimGL names, small fonts, unseeded randomness and long run_times", () => {
    const code = [
      "rng = np.random.default_rng()",
      'with self.beat("s1b1") as duration:',
      '    self.play(ShowCreation(Text("Hi", font_size=20)), run_time=5)',
    ].join("\n");

    expect(codeIssues(code, durations)).toEqual([
      expect.stringContaining("ShowCreation, which is ManimGL"),
      expect.stringContaining("font_size to 20"),
      expect.stringContaining("unseeded randomness"),
      expect.stringContaining("Beat s1b1 has an animation with run_time=5"),
    ]);
  });
});

const layoutItem = (
  text: string,
  box: LayoutItem["box"],
  fontSize: number | null = 40,
): LayoutItem => ({
  text,
  box,
  fontSize,
});

const layoutAudit = (items: LayoutItem[], seconds: number[]) => ({
  frameWidth: 14.2,
  frameHeight: 8,
  samples: seconds.map((time) => ({ seconds: time, items })),
});

describe("layoutNotes", () => {
  it("passes text laid out inside the frame", () => {
    const items = [
      layoutItem("Title", [-2, 3, 2, 3.5]),
      layoutItem("Caption", [-2, -3.5, 2, -3]),
    ];

    expect(layoutNotes(layoutAudit(items, [0, 0.25, 0.5, 2]))).toEqual([]);
  });

  it("flags text off the frame, overlapping text and tiny text that persist", () => {
    const items = [
      layoutItem("Title", [-2, 3, 2, 3.5]),
      layoutItem("Subtitle", [-1.5, 2.9, 1.5, 3.4]),
      layoutItem("Falling off", [5, 0, 9, 0.5]),
      layoutItem("footnote", [-0.5, -3.5, 0.5, -3.3], 14),
      layoutItem("x^2", [0, 0, 0.1, 0.12], null),
    ];

    expect(layoutNotes(layoutAudit(items, [1, 1.25, 1.5]))).toEqual([
      expect.stringContaining(
        '"Falling off" is 48% outside the frame from 1.0s to 1.5s',
      ),
      expect.stringContaining('"Subtitle" and "Title" overlap'),
      expect.stringContaining('"footnote" is too small to read'),
      expect.stringContaining('"x^2" is too small to read'),
    ]);
  });

  it("ignores problems that flash by in a single sample", () => {
    const items = [
      layoutItem("Falling off", [5, 0, 9, 0.5]),
      layoutItem("footnote", [0, 0, 1, 0.2], 14),
    ];

    expect(layoutNotes(layoutAudit(items, [1]))).toEqual([]);
  });

  it("counts a problem held through a long wait, sampled only at its ends", () => {
    expect(
      layoutNotes(
        layoutAudit([layoutItem("Falling off", [5, 0, 9, 0.5])], [1, 3]),
      ),
    ).toHaveLength(1);
  });
});

describe("metricNotes", () => {
  const clean: SceneMetrics = {
    durationSeconds: 10,
    blankRuns: [],
    longestStillSeconds: 2,
    stillShare: 0.5,
    jumpSeconds: [],
    contrast: [{ text: "Title", seconds: 1, contrast: 12 }],
  };

  it("passes a clean scene", () => {
    expect(metricNotes(clean)).toEqual([]);
  });

  it("flags blank stretches, freezes, pops and low contrast", () => {
    expect(
      metricNotes({
        ...clean,
        blankRuns: [
          [4.5, 5.8],
          [7, 7.1],
        ],
        longestStillSeconds: 7.5,
        jumpSeconds: [0.1, 3.2],
        contrast: [
          { text: "Faint", seconds: 1, contrast: 2.1 },
          { text: "Faint", seconds: 2, contrast: 2.4 },
          { text: "Fading in", seconds: 1, contrast: 1.5 },
          { text: "Fading in", seconds: 2, contrast: 9 },
          { text: "Fading in", seconds: 3, contrast: 9 },
        ],
      }),
    ).toEqual([
      expect.stringContaining("blank from 4.5s to 5.8s"),
      expect.stringContaining("Nothing moves for 7.5s"),
      expect.stringContaining("changes abruptly at 3.2s,"),
      expect.stringContaining('"Faint" has a contrast of 2.1:1'),
    ]);
  });
});

describe("film checks", () => {
  const metrics = {
    durationSeconds: 60,
    fastRatio: 0.2,
    longestStillSeconds: 3,
    blankRuns: [],
    bluePurpleShare: 0.1,
    loudness: { integratedLufs: -14.3, truePeakDb: -1.6 },
  };

  it("passes a video on target", () => {
    expect(filmIssues(metrics, -14, false)).toEqual([]);
  });

  it("lets styles meant to be blue skip the palette check", () => {
    expect(filmIssues({ ...metrics, bluePurpleShare: 0.9 }, -14, true)).toEqual(
      [],
    );

    expect(
      filmIssues({ ...metrics, bluePurpleShare: 0.9 }, -14, false),
    ).toEqual([
      expect.stringContaining("90% of the video is washed in blue and purple"),
    ]);
  });

  it("reports slow, blue-purple or off-target videos", () => {
    expect(
      filmIssues(
        {
          ...metrics,
          fastRatio: 0.01,
          bluePurpleShare: 0.6,
          loudness: { integratedLufs: -20, truePeakDb: -3 },
        },
        -14,
        false,
      ),
    ).toEqual([
      expect.stringContaining("Only 1% of the video is in quick motion"),
      expect.stringContaining("60% of the video is washed in blue and purple"),
      expect.stringContaining("loudness is -20 LUFS"),
    ]);
  });

  it("lists the scenes with blocking findings once each, in order", () => {
    expect(
      blockingScenes([
        { sceneNumber: 3, severity: "blocking", source: "review", issue: "a" },
        { sceneNumber: 1, severity: "minor", source: "review", issue: "b" },
        { sceneNumber: 2, severity: "blocking", source: "film", issue: "c" },
        { sceneNumber: 3, severity: "blocking", source: "film", issue: "d" },
      ]),
    ).toEqual([2, 3]);
  });
});

describe("narration audio", () => {
  it("measures PCM and wraps it in a WAV header", () => {
    const pcm = new Uint8Array(NARRATION_SAMPLE_RATE * 2 * 1.5);
    const wav = Buffer.from(toWav(pcm));

    expect(pcmDurationSeconds(pcm)).toBe(1.5);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(NARRATION_SAMPLE_RATE);
    expect(wav.readUInt32LE(40)).toBe(pcm.byteLength);
    expect(wav.byteLength).toBe(44 + pcm.byteLength);
  });
});

describe("style candidates", () => {
  it("keeps the model's distinct picks in order", () => {
    expect(
      pickCandidates({
        candidates: [
          { styleId: "paper", reason: "" },
          { styleId: "paper", reason: "" },
          { styleId: "blueprint", reason: "" },
          { styleId: "pixel", reason: "" },
          { styleId: "chalkboard", reason: "" },
        ],
      }),
    ).toEqual(["paper", "blueprint", "pixel"]);
  });

  it("tops up too few picks with the default style, then the registry's order", () => {
    expect(
      pickCandidates({ candidates: [{ styleId: "paper", reason: "" }] }),
    ).toEqual([
      "paper",
      DEFAULT_STYLE_ID,
      STYLE_IDS.find((id) => id !== "paper" && id !== DEFAULT_STYLE_ID),
    ]);
  });

  it("ranks stills by score, preferring the earlier candidate on a tie", () => {
    const { ranked, winner } = rankStills(["chalkboard", "paper", "pixel"], {
      scores: [
        { styleId: "pixel", score: 8, reason: "Crisp" },
        { styleId: "chalkboard", score: 8, reason: "Clear" },
        { styleId: "flat-vector", score: 10, reason: "Never rendered" },
      ],
    });

    expect(winner).toBe("chalkboard");

    expect(ranked).toEqual([
      { styleId: "chalkboard", score: 8, reason: "Clear" },
      { styleId: "paper", score: 0, reason: "Not scored" },
      { styleId: "pixel", score: 8, reason: "Crisp" },
    ]);
  });
});

describe("paletteIssues", () => {
  const paper = STYLE_PACKS.paper;

  it("accepts palette roles and the palette's own hex colors", () => {
    const code =
      "Circle(color=self.palette.primary)\n" +
      `Square(color="${paper.palette.accent.toUpperCase()}")`;

    expect(paletteIssues(code, paper)).toEqual([]);
  });

  it("flags hex colors outside the palette and Manim's named colors, once each", () => {
    expect(
      paletteIssues(
        'Circle(color="#123456")\nSquare(color=BLUE_C)\nDot(color=BLUE_C, fill_color=WHITE)',
        paper,
      ),
    ).toEqual([
      expect.stringContaining("#123456 aren't in the Paper sketch palette"),
      expect.stringContaining("named colors BLUE_C, WHITE"),
    ]);
  });

  it("accepts every style pack's own example", () => {
    STYLE_IDS.forEach((id) =>
      expect(paletteIssues(STYLE_PACKS[id].example, STYLE_PACKS[id])).toEqual(
        [],
      ),
    );
  });
});

const circleDraft = (narrations: string[][]): DraftScript => ({
  title: "Circles",
  scenes: narrations.map((beats, index) => ({
    title: `Scene ${index + 1}`,
    visualPlan: "A circle",
    beats: beats.map(beat),
  })),
});

const draftedCircles = (narrations: string[][]) => ({
  script: toScript(circleDraft(narrations)),
  issues: [],
});

const narrationClip = (beatId: string) => ({
  beatId,
  file: `${beatId}.wav`,
  durationSeconds: 2,
  wav: new Uint8Array(),
});

const animatedScene = (sceneNumber: number) =>
  ({ scene: { number: sceneNumber } }) as AnimatedScene;

describe("production", () => {
  const original = draftedCircles([
    ["A radius.", "A diameter."],
    ["Pi r squared."],
  ]);

  const brief = {
    topic: "Circles",
    durationSeconds: 30,
    style: "auto" as const,
  };

  it("finds the changed beats and every scene that differs", () => {
    const next = draftedCircles([
      ["A radius.", "A chord."],
      ["Pi r squared."],
      ["Two pi r."],
    ]);

    expect(diffScripts(original.script, next.script)).toEqual({
      changedBeats: ["s1b2", "s3b1"],
      affectedScenes: [1, 3],
    });
  });

  it("drops only the scenes a revision touched or removed, keeping every clip", () => {
    const narrated = ProductionServices.withClips(
      ProductionServices.start(brief, original),
      [narrationClip("s1b1"), narrationClip("s1b2"), narrationClip("s2b1")],
    );

    const production = ProductionServices.withScenes(narrated, [
      animatedScene(1),
      animatedScene(2),
    ]);

    const { production: revised } = ProductionServices.revise(
      production,
      draftedCircles([["A radius.", "A chord."]]),
    );

    expect([...revised.scenes.keys()]).toEqual([]);
    expect(revised.clips.size).toBe(3);

    const { production: untouched } = ProductionServices.revise(
      production,
      draftedCircles([
        ["A radius.", "A diameter."],
        ["Pi r squared, the area."],
      ]),
    );

    expect([...untouched.scenes.keys()]).toEqual([1]);
    expect([...unnarratedBeats(untouched)]).toEqual(["s2b1"]);
  });

  it("reuses a clip for a beat that moved, under its new id", () => {
    const production = ProductionServices.withClips(
      ProductionServices.start(brief, original),
      [narrationClip("s1b1"), narrationClip("s1b2"), narrationClip("s2b1")],
    );

    const { production: moved } = ProductionServices.revise(
      production,
      draftedCircles([["Pi r squared."], ["A radius."]]),
    );

    expect(
      scriptClips(moved).map(({ beatId, file }) => [beatId, file]),
    ).toEqual([
      ["s1b1", "s1b1.wav"],
      ["s2b1", "s2b1.wav"],
    ]);

    expect(unnarratedBeats(moved).size).toBe(0);
  });
});

describe("checkpoint replies", () => {
  const options = [{ id: "paper", description: "Paper sketch" }];

  const parsed = {
    optionId: null,
    notes: null,
    sceneNumbers: [],
    changesNarration: false,
  };

  it("keeps picks of offered options and approvals", () => {
    expect(toDecision({ ...parsed, action: "approve" }, "ok", options)).toEqual(
      { action: "approve" },
    );

    expect(
      toDecision(
        { ...parsed, action: "choose", optionId: "paper" },
        "paper",
        options,
      ),
    ).toEqual({
      action: "choose",
      optionId: "paper",
    });
  });

  it("reads a pick of an option that wasn't offered as changes in the requester's words", () => {
    expect(
      toDecision(
        { ...parsed, action: "choose", optionId: "neon" },
        "Make it neon",
        options,
      ),
    ).toEqual({
      action: "revise",
      notes: "Make it neon",
      sceneNumbers: [],
      changesNarration: false,
    });
  });

  it("asks only at the checkpoints a level covers", () => {
    expect(asksAt("none", "script")).toBe(false);
    expect(asksAt("key", "style")).toBe(true);
    expect(asksAt("key", "storyboard")).toBe(false);
    expect(asksAt("all", "storyboard")).toBe(true);
  });

  it("tabulates the script for review, escaping pipes", () => {
    const table = scriptTable(toScript(circleDraft([["Either a | b."]])));

    expect(table).toContain(
      "| 1. Scene 1 | s1b1 | Either a \\| b. | A circle |  |",
    );
  });
});

describe("project files", () => {
  const voice = { provider: "cartesia" as const, voiceId: "narrator" };
  const pcm = new Uint8Array(NARRATION_SAMPLE_RATE * 2 * 1.5);
  const wav = toWav(pcm);

  const production = () => {
    const script = toScript(
      circleDraft([["A radius.", "A diameter."], ["Pi r squared."]]),
    );

    const started = ProductionServices.start(
      { topic: "Circles", durationSeconds: 30, style: "auto" },
      { script, issues: [] },
    );

    const narrated = ProductionServices.withClips(
      { ...started, style: requestedStyle("paper") },
      ["s1b1", "s1b2", "s2b1"].map((beatId) => ({
        beatId,
        file: `${beatId}.wav`,
        durationSeconds: 1.5,
        wav,
      })),
    );

    return ProductionServices.withScenes(
      narrated,
      script.scenes.map(
        (scene) =>
          ({
            scene,
            code: `class ${scene.className}: ...`,
            notes: [],
          }) as unknown as AnimatedScene,
      ),
    );
  };

  it("round-trips a production, measuring each clip from its audio", () => {
    const project = JSON.parse(JSON.stringify(toProject(production(), voice)));
    const restored = fromProject(project, voice);

    expect(restored.style.pack.id).toBe("paper");

    expect(
      [...restored.scenes.values()].map(({ scene, code, sheet }) => [
        scene.className,
        code,
        sheet,
      ]),
    ).toEqual([
      ["Scene1", "class Scene1: ...", undefined],
      ["Scene2", "class Scene2: ...", undefined],
    ]);

    expect(restored.clips.get(clipKey("Pi r squared."))).toEqual(
      expect.objectContaining({ beatId: "s2b1", durationSeconds: 1.5 }),
    );

    expect(unnarratedBeats(restored).size).toBe(0);
    expect(restored.renders.size).toBe(0);
  });

  it("records the narration again when the voice changed or a clip isn't a narration WAV", () => {
    const project = toProject(production(), voice);

    expect(
      fromProject(project, { ...voice, voiceId: "someone else" }).clips.size,
    ).toBe(0);

    const tampered = {
      ...project,
      clips: project.clips.map((clip, index) =>
        index === 0
          ? { ...clip, wav: Buffer.from("RIFF").toString("base64") }
          : clip,
      ),
    };

    expect([...unnarratedBeats(fromProject(tampered, voice))]).toEqual([
      "s1b1",
    ]);
  });

  it("reads back the audio toWav wrote, and nothing else", () => {
    expect(wavPcm(wav)).toEqual(pcm);
    expect(wavPcm(new Uint8Array(44))).toBeUndefined();
  });
});

describe("edit attachments", () => {
  it("finds a project file before a video among the attachments", () => {
    expect(
      editableFile([remoteFile("notes.txt", "text/plain")]),
    ).toBeUndefined();

    expect(editableFile([remoteFile("clip.MOV", "")])?.kind).toBe("video");

    expect(
      editableFile([
        remoteFile("clip.mp4", "video/mp4"),
        remoteFile("project.json", "application/json"),
      ])?.kind,
    ).toBe("project");
  });

  it(`keeps at most ${MAX_EDIT_IMAGES} images, by type or extension, skipping ones too big to use`, () => {
    const files = [
      remoteFile("launch.mp4", "video/mp4"),
      remoteFile("huge.png", "image/png", "x".repeat(MAX_EDIT_IMAGE_BYTES + 1)),
      remoteFile("logo.PNG", ""),
      remoteFile("photo", "image/jpeg"),
      ...["a", "b", "c", "d", "e"].map((name) =>
        remoteFile(`${name}.webp`, "image/webp"),
      ),
    ];

    expect(editImages(files).map(({ name }) => name)).toEqual([
      "logo.PNG",
      "photo",
      "a.webp",
      "b.webp",
      "c.webp",
      "d.webp",
    ]);
  });

  it("builds from code and documents, and from videos only on a canvas, skipping ones too big to use", () => {
    const files = [
      remoteFile("Graph.tsx", "text/plain"),
      remoteFile("graph.css", "text/css"),
      remoteFile("answer.md", "text/markdown"),
      remoteFile("project.json", "application/json"),
      remoteFile("logo.png", "image/png"),
      remoteFile("huge.tsx", "", "x".repeat(MAX_REFERENCE_TEXT_BYTES + 1)),
      remoteFile("demo.webm", "video/webm"),
    ];

    const names = (footage: SourceFootage) =>
      referenceFiles(files, footage).map(({ name }) => name);

    expect(names({ kind: "video", video: files[6]! })).toEqual([
      "Graph.tsx",
      "graph.css",
      "answer.md",
    ]);

    expect(
      names({ kind: "canvas", canvas: { durationSeconds: 10, aspect: "1:1" } }),
    ).toEqual(["Graph.tsx", "graph.css", "answer.md", "demo.webm"]);
  });

  it("reads documents for directions, but never code sent as plain text", () => {
    const files = [
      remoteFile("Graph.tsx", "text/plain"),
      remoteFile("answer.md", "text/markdown"),
      remoteFile("notes", "text/plain"),
    ];

    expect(editDocuments(files).map(({ name }) => name)).toEqual([
      "answer.md",
      "notes",
    ]);
  });
});

describe("studio files", () => {
  it("places attached files in a project directory under safe, distinct names", () => {
    expect(
      projectFiles(
        [
          remoteFile("My Graph.tsx", ""),
          remoteFile("../../etc/passwd", ""),
          remoteFile("My Graph.tsx", ""),
          remoteFile("...", ""),
        ],
        "reference",
      ),
    ).toEqual([
      "reference/My-Graph.tsx",
      "reference/passwd",
      "reference/3-My-Graph.tsx",
      "reference/file",
    ]);
  });

  it("ingests an upload, or makes a canvas of the shape asked for", () => {
    expect(
      ingestCommand(
        { kind: "video", video: remoteFile("launch.mp4", "video/mp4") },
        false,
      ),
    ).toMatch(/^vid ingest \S+uploads\/source && rm /);

    expect(
      ingestCommand(
        { kind: "canvas", canvas: { durationSeconds: 20, aspect: "9:16" } },
        true,
      ),
    ).toMatch(/^vid ingest --canvas 1080x1920 --seconds 20 --pack \S+$/);
  });
});
