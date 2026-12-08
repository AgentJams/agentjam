import { objectFromText } from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_COLORS, DEFAULT_FONTS } from "../src/brief/constants.js";
import { BriefServices } from "../src/brief/services.js";
import {
  briefSchema,
  type Amendment,
  type Brief,
  type Direction,
  type Footage,
} from "../src/brief/types.js";
import {
  amendLedger,
  assignShots,
  briefJson,
  expectations,
  hexColor,
  judgeRows,
  ledgerChanges,
  ledgerFromJson,
  ledgerLines,
  placeLedger,
  tokensCss,
  toLedger,
  toTheme,
  unmetRows,
} from "../src/brief/utils.js";
import type { EditContext } from "../src/editing/types.js";
import { textStep } from "./fakes.js";

const SPOKEN =
  "most editors are stuck in the stone age so we built something new it handles captions b-roll and color " +
  "and honestly most editors are stuck in the stone age";

const footage = (keep: Footage["keep"] = [[0, 30]]): Footage => {
  const words = SPOKEN.split(" ").map((word, index) => ({
    word,
    start: index,
    end: index + 0.8,
  }));

  const offsets = keep.map(
    ([start], index) =>
      keep.slice(0, index).reduce((total, [from, to]) => total + to - from, 0) -
      start,
  );

  return {
    durationSeconds: keep.reduce(
      (total, [start, end]) => total + end - start,
      0,
    ),
    keep,
    words: words.flatMap((word) => {
      const index = keep.findIndex(
        ([start, end]) => word.start >= start && word.start < end,
      );

      return index === -1
        ? []
        : [
            {
              ...word,
              start: word.start + offsets[index]!,
              end: word.end + offsets[index]!,
            },
          ];
    }),
  };
};

const direction = (
  words: string,
  anchor: Partial<Direction["anchor"]>,
  texts: string[] = [],
  together = false,
): Direction => ({
  words,
  check: `The video shows: ${words}`,
  anchor: { kind: "phrase", quote: null, start: null, end: null, ...anchor },
  onScreenText: texts,
  together,
});

const BRIEF: Brief = {
  theme: {
    colors: [
      { role: "accent", hex: "EE8148", use: "highlights" },
      { role: "ink", hex: "#fff", use: "" },
      { role: "extra", hex: "#EE8148", use: "said twice" },
      { role: "extra", hex: "sunset", use: "not a colour" },
    ],
    fonts: [
      { role: "display", family: "archivo black" },
      { role: "body", family: "Helvetica Neue" },
    ],
    pace: " fast ",
    tone: null,
  },
  lines: [
    "Most editors are stuck in the Stone Age.",
    "So we built something new.",
  ],
  directions: [
    direction(
      "(big text behind my head: STUCK IN THE STONE AGE)",
      { quote: "stuck in the stone age" },
      ["Stuck in the Stone Age"],
      true,
    ),
    direction(
      "[labels pop in one by one and stay]",
      { quote: "captions, b-roll and color" },
      ["Captions", "B-roll", "Color"],
      true,
    ),
    direction("logo at 0:25", { kind: "time", start: 25, end: null }),
    direction("captions throughout", { kind: "video" }),
    direction("when I say 'ship it', confetti", { quote: "ship it" }),
  ],
};

const AMENDMENT: Amendment = {
  theme: {
    colors: [{ role: "accent", hex: "#00ff88", use: "" }],
    fonts: [],
    pace: null,
    tone: "playful",
  },
  lines: [],
  directions: [
    direction("end on the logo", { kind: "time", start: 28, end: 30 }, [
      "AgentJam",
    ]),
  ],
  retired: ["d3"],
};

const context = (
  model: MockLanguageModelV4,
  objectOutput: "json" | "structured" = "json",
): EditContext => {
  const task = {
    signal: new AbortController().signal,
    incrementCost: vi.fn(),
  } as unknown as IncomingTask;

  return {
    models: { script: model, animation: model, review: model, objectOutput },
    task,
  };
};

const promptText = ({ prompt }: LanguageModelV4CallOptions) =>
  JSON.stringify(prompt);

describe("brief theme", () => {
  it.each([
    ["#EE8148", "#ee8148"],
    ["ee8148", "#ee8148"],
    ["#fff", "#ffffff"],
    [" White ", "#ffffff"],
    ["sunset", undefined],
    ["#12345", undefined],
  ])("reads the colour %s as %s", (written, hex) => {
    expect(hexColor(written)).toBe(hex);
  });

  it("keeps each readable colour once, and swaps a font the studio lacks for its default", () => {
    const theme = toTheme(BRIEF.theme);

    expect(theme.colors).toEqual([
      { role: "accent", hex: "#ee8148", use: "highlights" },
      { role: "ink", hex: "#ffffff", use: "" },
    ]);

    expect(theme.fonts).toEqual([
      { role: "display", family: "Archivo Black", requested: "archivo black" },
      { role: "body", family: DEFAULT_FONTS.body, requested: "Helvetica Neue" },
    ]);

    expect(theme.pace).toBe("fast");
  });

  it("writes the brief's colours and fonts as the tokens the starters use, with defaults for what it leaves open", () => {
    expect(tokensCss(toTheme(BRIEF.theme))).toBe(
      [
        ":root {",
        "  --accent: #ee8148;",
        "  --ink: #ffffff;",
        `  --surface: ${DEFAULT_COLORS.surface};`,
        '  --font-display: "Archivo Black";',
        `  --font-body: "${DEFAULT_FONTS.body}";`,
        "  --safe: 96px;",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("numbers colours that share a role", () => {
    const theme = toTheme({
      ...BRIEF.theme,
      colors: [
        { role: "accent", hex: "#111111", use: "" },
        { role: "accent", hex: "#222222", use: "" },
      ],
    });

    expect(tokensCss(theme)).toContain(
      "  --accent: #111111;\n  --accent-2: #222222;",
    );
  });
});

describe("requirement ledger", () => {
  it("places each direction where its phrase is said, on the take after the direction before it", () => {
    const { rows } = toLedger("Edit it", BRIEF, footage());

    expect(rows.map(({ id, span }) => [id, span])).toEqual([
      ["d1", { start: 3, end: 7.8 }],
      ["d2", { start: 15, end: 18.8 }],
      ["d3", { start: 25, end: 29 }],
      ["d4", { start: 0, end: 30 }],
      ["d5", null],
    ]);

    expect(rows[0]!.takes).toEqual([
      { start: 3, end: 7.8 },
      { start: 24, end: 28.8 },
    ]);
  });

  it("places a later direction on the phrase's later take", () => {
    const repeated: Brief = {
      ...BRIEF,
      directions: [
        BRIEF.directions[1]!,
        direction("(shake the frame)", { quote: "stuck in the stone age" }),
      ],
    };

    expect(toLedger("Edit it", repeated, footage()).rows[1]!.span).toEqual({
      start: 24,
      end: 28.8,
    });
  });

  it("matches the script's lines to their takes", () => {
    const { lines } = toLedger("Edit it", BRIEF, footage());

    expect(lines[0]).toEqual({
      text: "Most editors are stuck in the Stone Age.",
      takes: [
        { start: 0, end: 7.8 },
        { start: 21, end: 28.8 },
      ],
    });
  });

  it("moves every row when the base is cut, and leaves a row whose moment was cut unplaced", () => {
    const ledger = assignShots(toLedger("Edit it", BRIEF, footage()), [
      { id: "stone-age", directions: ["d1"] },
    ]);

    const cut = placeLedger(ledger, footage([[8, 22]]));

    expect(cut.rows.map(({ id, span }) => [id, span])).toEqual([
      ["d1", null],
      ["d2", { start: 7, end: 10.8 }],
      ["d3", null],
      ["d4", { start: 0, end: 14 }],
      ["d5", null],
    ]);

    expect(cut.rows[0]!.shots).toEqual(["stone-age"]);
  });

  it("writes the text a row must show as vid check expectations", () => {
    const { rows } = toLedger("Edit it", BRIEF, footage());

    expect(expectations(rows[0]!)).toEqual(["Stuck in the Stone Age"]);
    expect(expectations(rows[1]!)).toEqual(["Captions|B-roll|Color"]);

    expect(expectations({ ...rows[1]!, together: false })).toEqual([
      "Captions",
      "B-roll",
      "Color",
    ]);

    expect(expectations(rows[3]!)).toEqual([]);
  });

  it("tracks each row from open to judged, and reopens the rows of a shot built again", () => {
    const assigned = assignShots(toLedger("Edit it", BRIEF, footage()), [
      { id: "stone-age", directions: ["d1"] },
    ]);

    const judged = judgeRows(assigned, [
      { id: "d1", pass: true, note: "All four words sit behind the speaker" },
      { id: "d2", pass: false, note: "Only one label is ever on screen" },
    ]);

    expect(unmetRows(judged).map(({ id }) => id)).toEqual([
      "d2",
      "d3",
      "d4",
      "d5",
    ]);

    expect(ledgerLines(judged)[1]).toContain("d2 [fail]");

    expect(ledgerLines(judged)[1]).toContain(
      "note: Only one label is ever on screen",
    );

    const rebuilt = assignShots(judged, [{ id: "stone-age", directions: [] }]);

    expect(rebuilt.rows[0]).toMatchObject({
      verdict: "open",
      note: null,
      shots: ["stone-age"],
    });

    expect(rebuilt.rows[1]!.verdict).toBe("fail");
  });

  it("amends a ledger with what a later request adds, withdraws and restyles, leaving the other rows as judged", () => {
    const judged = judgeRows(
      assignShots(toLedger("Edit it", BRIEF, footage()), [
        { id: "stone-age", directions: ["d1"] },
      ]),
      [{ id: "d1", pass: true, note: "All four words sit behind the speaker" }],
    );

    const amended = amendLedger(judged, AMENDMENT, footage());
    const { added, retired } = ledgerChanges(judged, amended);

    expect(amended.rows.map(({ id }) => id)).toEqual([
      "d1",
      "d2",
      "d4",
      "d5",
      "d6",
    ]);

    expect(amended.rows[0]).toEqual(judged.rows[0]);

    expect(amended.rows.at(-1)).toMatchObject({
      id: "d6",
      verdict: "open",
      shots: [],
      span: { start: 28, end: 30 },
      texts: ["AgentJam"],
    });

    expect(added.map(({ id }) => id)).toEqual(["d6"]);

    expect(retired.map(({ id, words }) => [id, words])).toEqual([
      ["d3", "logo at 0:25"],
    ]);

    expect(amended.theme.colors).toEqual([
      expect.objectContaining({ role: "ink", hex: "#ffffff" }),
      expect.objectContaining({ role: "accent", hex: "#00ff88" }),
    ]);

    expect(amended.theme).toMatchObject({
      pace: "fast",
      tone: "playful",
      fonts: judged.theme.fonts,
    });

    expect(amended.lines).toEqual(judged.lines);
  });

  it("leaves a ledger as it was when a reply only approves", () => {
    const ledger = toLedger("Edit it", BRIEF, footage());

    const approval: Amendment = {
      theme: { colors: [], fonts: [], pace: null, tone: null },
      lines: [],
      directions: [],
      retired: [],
    };

    expect(amendLedger(ledger, approval, footage())).toEqual(ledger);
  });

  it("reads a ledger back from a project's brief, and refuses a file that isn't one", () => {
    const ledger = toLedger("Edit it", BRIEF, footage());

    expect(ledgerFromJson(briefJson(ledger))).toEqual(ledger);
    expect(ledgerFromJson("not json")).toBeUndefined();

    expect(
      ledgerFromJson(
        JSON.stringify({
          instructions: "Edit it",
          directions: [{ id: "../d1" }],
        }),
      ),
    ).toBeUndefined();
  });

  it("writes the sandbox's brief with the theme colours vid check reads", () => {
    const written = JSON.parse(
      briefJson(toLedger("Edit it", BRIEF, footage())),
    ) as {
      theme: { colors: { role: string; hex: string }[] };
      directions: { id: string }[];
    };

    expect(written.theme.colors).toEqual([
      expect.objectContaining({ role: "accent", hex: "#ee8148" }),
      expect.objectContaining({ role: "ink", hex: "#ffffff" }),
    ]);

    expect(written.directions.map(({ id }) => id)).toEqual([
      "d1",
      "d2",
      "d3",
      "d4",
      "d5",
    ]);
  });
});

describe("BriefServices", () => {
  it("reads a brief written as JSON inside prose", () => {
    expect(
      objectFromText(
        briefSchema,
        `Here it is:\n\`\`\`json\n${JSON.stringify(BRIEF)}\n\`\`\``,
        "brief",
      ).value,
    ).toEqual(BRIEF);

    expect(objectFromText(briefSchema, "no json", "brief").issues).toEqual([
      expect.stringContaining("one JSON object"),
    ]);

    expect(
      objectFromText(briefSchema, '{"theme": {}}', "brief").issues.join(" "),
    ).toContain("The brief's");
  });

  it("sends the instructions and every document to the model, and returns its brief", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [textStep(JSON.stringify(BRIEF))],
    });

    const documents = [
      {
        kind: "text" as const,
        name: "script.md",
        text: "(big text) Most editors are stuck.",
      },
      {
        kind: "pdf" as const,
        name: "brief.pdf",
        data: new Uint8Array([37, 80, 68, 70]),
      },
    ];

    const brief = await BriefServices.read(
      "Make it pop",
      documents,
      "video",
      context(model),
    );

    const sent = promptText(model.doGenerateCalls[0]!);

    expect(brief).toEqual(BRIEF);
    expect(sent).toContain("Make it pop");
    expect(sent).toContain("(big text) Most editors are stuck.");
    expect(sent).toContain("application/pdf");
    expect(sent).not.toContain("never to a phrase");
  });

  it("shows the model the ledger and the question when it reads a reply into what it changes", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [textStep(JSON.stringify(AMENDMENT))],
    });

    const ledger = toLedger("Edit it", BRIEF, footage());

    const amendment = await BriefServices.amend(
      ledger,
      "Drop the logo, end on AgentJam instead",
      "Does this plan look right?",
      [],
      "video",
      context(model),
    );

    const sent = promptText(model.doGenerateCalls[0]!);

    expect(amendment).toEqual(AMENDMENT);
    expect(sent).toContain("d3 [open]");
    expect(sent).toContain("logo at 0:25");
    expect(sent).toContain("Colour #ee8148 as accent");
    expect(sent).toContain("Does this plan look right?");
    expect(sent).toContain("Drop the logo, end on AgentJam instead");
    expect(sent).toContain("the earlier directions it withdraws");
  });

  it("tells the model a canvas has no spoken words to anchor directions to, when reading and amending", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        textStep(JSON.stringify(BRIEF)),
        textStep(JSON.stringify(AMENDMENT)),
      ],
    });

    await BriefServices.read("Animate the graph", [], "canvas", context(model));

    await BriefServices.amend(
      toLedger("Animate the graph", BRIEF, footage()),
      "Slow the ending",
      undefined,
      [],
      "canvas",
      context(model),
    );

    const [read, amended] = model.doGenerateCalls.map(promptText);

    expect(read).toContain("never to a phrase");
    expect(amended).toContain("never to a phrase");
  });

  it("asks again when the reply isn't a brief, and fails after the last draft", async () => {
    const recovering = new MockLanguageModelV4({
      doGenerate: [textStep("Sure!"), textStep(JSON.stringify(BRIEF))],
    });

    expect(
      await BriefServices.read("Make it pop", [], "video", context(recovering)),
    ).toEqual(BRIEF);

    expect(promptText(recovering.doGenerateCalls[1]!)).toContain(
      "one JSON object",
    );

    const failing = new MockLanguageModelV4({
      doGenerate: [textStep("Sure!"), textStep("Still no")],
    });

    await expect(
      BriefServices.read("Make it pop", [], "video", context(failing)),
    ).rejects.toThrow("couldn't be read after 2 drafts");
  });
});
