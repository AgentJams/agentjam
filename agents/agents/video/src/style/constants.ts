import type { StyleId, StylePack } from "./types.js";

export const STYLE_IDS = [
  "classic-dark",
  "chalkboard",
  "blueprint",
  "flat-vector",
  "paper",
  "pixel",
  "minimal",
] as const;

export const DEFAULT_STYLE_ID: StyleId = "classic-dark";
export const BAKEOFF_CANDIDATES = 3;
export const MAX_BAKEOFF_STEPS = 6;
export const MAX_STYLE_NOTES_CHARS = 500;

export const MANIM_COLOR_NAMES =
  /\b(?:PURE_)?(?:BLUE|TEAL|GREEN|YELLOW|GOLD|RED|MAROON|PURPLE|PINK|ORANGE|GRAY|GREY|LIGHT_GRAY|DARK_GRAY|LIGHT_GREY|DARK_GREY|DARK_BLUE|DARK_BROWN|LIGHT_BROWN|LIGHT_PINK|WHITE|BLACK)(?:_[A-E])?\b/g;

const HAND_HELPERS = [
  "`from styles.hand import wobble, sketch_rect, sketch_line, jitter_text`",
  "`wobble(mobject, amount=0.03, seed=n)` makes a shape's lines waver like a hand's",
  "`sketch_rect(width, height, seed=n, color=...)` and `sketch_line(start, end, seed=n, color=...)` draw strokes whose ends overshoot",
  "`jitter_text(Text(...), seed=n)` nudges each letter, as if lettered by hand",
  "Give every call its own seed, so drawings differ from each other but never change between frames",
];

export const STYLE_PACKS: Record<StyleId, StylePack> = {
  "classic-dark": {
    id: "classic-dark",
    name: "Classic dark",
    summary:
      "The 3Blue1Brown look: crisp vector shapes and LaTeX in bright, saturated colors on a near-black background",
    suitedFor:
      "math, physics, algorithms and any topic built on equations, graphs and geometry",
    palette: {
      background: "#111111",
      text: "#FFFFFF",
      primary: "#58C4DD",
      secondary: "#83C167",
      accent: "#FFFF00",
      highlight: "#FC6255",
      muted: "#888888",
    },
    font: null,
    strokeWidth: 4,
    texture: "none",
    grain: false,
    timing: { enterSeconds: [0.7, 1.3], exitSeconds: [0.35, 0.55] },
    mustHave: [
      "Exact, clean geometry with smooth easing",
      "Color carries meaning: each quantity keeps one color everywhere it appears",
      "LaTeX for every formula",
    ],
    forbidden: [
      "Textures or hand-drawn wobble",
      "More than four colors on screen at once",
    ],
    knownFailures: [
      {
        failure:
          "Every object is a different bright color, so color stops meaning anything",
        fix: "Assign each recurring quantity one role color and keep everything else in text or muted",
      },
    ],
    helpers: [],
    example: `square = Square(side_length=2, color=self.palette.primary, fill_opacity=0.3)
label = MathTex("a^2", color=self.palette.primary).next_to(square, DOWN)`,
    allowBluePurple: false,
  },
  chalkboard: {
    id: "chalkboard",
    name: "Chalkboard",
    summary:
      "A lecture on a green slate: chalky pastel strokes, slightly wavering lines and hand-lettered text",
    suitedFor:
      "classroom topics, proofs, history of science and friendly introductions for students",
    palette: {
      background: "#22332B",
      text: "#F2F0E6",
      primary: "#9ED8F0",
      secondary: "#F7E58B",
      accent: "#F4A6A6",
      highlight: "#FFB86B",
      muted: "#9DA89F",
    },
    font: "Comic Neue",
    strokeWidth: 5,
    texture: "chalk",
    grain: true,
    timing: { enterSeconds: [0.8, 1.4], exitSeconds: [0.4, 0.6] },
    mustHave: [
      "Lines that waver slightly and box corners that overshoot, as if drawn by hand",
      "Pastel chalk colors on the dark slate",
      "Shapes drawn with Create or Write, like chalk on a board",
    ],
    forbidden: [
      "Solid, saturated fills",
      "Perfectly straight construction lines everywhere",
    ],
    knownFailures: [
      {
        failure:
          "Exact Manim shapes that look like a slide pasted on a chalkboard",
        fix: "Wrap shapes in wobble() and draw boxes with sketch_rect()",
      },
      {
        failure: "Wobble so strong that diagrams look broken",
        fix: "Keep wobble amounts between 0.02 and 0.05",
      },
    ],
    helpers: HAND_HELPERS,
    example: `triangle = wobble(Polygon([-2, -1, 0], [2, -1, 0], [-2, 1.5, 0], color=self.palette.primary), seed=1)
frame = sketch_rect(5, 3.5, seed=2, color=self.palette.secondary)`,
    allowBluePurple: false,
  },
  blueprint: {
    id: "blueprint",
    name: "Blueprint",
    summary:
      "An engineering drawing: thin white and cyan lines on blueprint blue over a faint grid, with monospaced labels and dimension lines",
    suitedFor:
      "engineering, machines, architecture, computer systems and how things are built",
    palette: {
      background: "#0E3A66",
      text: "#EAF4FF",
      primary: "#FFFFFF",
      secondary: "#8FD3FF",
      accent: "#FFD166",
      highlight: "#FF7B7B",
      muted: "#6F96BE",
    },
    font: "IBM Plex Mono",
    strokeWidth: 3,
    texture: "grid",
    grain: false,
    timing: { enterSeconds: [0.7, 1.2], exitSeconds: [0.35, 0.5] },
    mustHave: [
      "Thin outlines with no or very light fills",
      "Dimension lines, arrows and callouts that label parts",
      "Shapes aligned to the grid, which spaces lines every half unit",
    ],
    forbidden: [
      "Thick strokes or heavy fills",
      "Warm, saturated colors outside the accent and highlight",
    ],
    knownFailures: [
      {
        failure: "Labels floating away from what they name",
        fix: "Attach every label with a thin leader line or Arrow to its part",
      },
    ],
    helpers: [],
    example: `body = Rectangle(width=4, height=2, color=self.palette.primary)
dimension = DoubleArrow(body.get_corner(DL) + DOWN * 0.4, body.get_corner(DR) + DOWN * 0.4, color=self.palette.secondary, buff=0)`,
    allowBluePurple: true,
  },
  "flat-vector": {
    id: "flat-vector",
    name: "Flat vector",
    summary:
      "Modern editorial illustration: bold flat shapes in a warm, harmonious palette on cream, with rounded corners and no outlines",
    suitedFor:
      "economics, biology, everyday science, product ideas and general audiences",
    palette: {
      background: "#FDF6E9",
      text: "#1F2933",
      primary: "#2A9D8F",
      secondary: "#E9C46A",
      accent: "#E76F51",
      highlight: "#F4A261",
      muted: "#8D99AE",
    },
    font: "Lato",
    strokeWidth: 6,
    texture: "none",
    grain: false,
    timing: { enterSeconds: [0.6, 1.1], exitSeconds: [0.3, 0.5] },
    mustHave: [
      "Closed shapes with solid fills at full opacity and stroke_width=0",
      "Rounded rectangles and circles built into simple icons",
      "Dark text on the light background",
    ],
    forbidden: [
      "Outlines around filled shapes",
      "Gradients, glows or white text",
    ],
    knownFailures: [
      {
        failure:
          "Shapes drawn as bare outlines, which look like a wireframe rather than an illustration",
        fix: "Give every closed shape fill_opacity=1, a fill color from the palette and stroke_width=0",
      },
    ],
    helpers: [],
    example: `coin = Circle(radius=1, fill_color=self.palette.secondary, fill_opacity=1, stroke_width=0)
card = RoundedRectangle(width=3, height=2, corner_radius=0.3, fill_color=self.palette.primary, fill_opacity=1, stroke_width=0)`,
    allowBluePurple: false,
  },
  paper: {
    id: "paper",
    name: "Paper sketch",
    summary:
      "A notebook sketch: ink and colored-pencil lines on warm paper, with hand-lettered text and loose, wavering strokes",
    suitedFor:
      "storytelling, history, philosophy, thought experiments and back-of-the-envelope reasoning",
    palette: {
      background: "#F4EBDD",
      text: "#2B2B2B",
      primary: "#1F4E79",
      secondary: "#B5403A",
      accent: "#3C7A4A",
      highlight: "#E0A100",
      muted: "#8A8178",
    },
    font: "Humor Sans",
    strokeWidth: 4,
    texture: "paper",
    grain: true,
    timing: { enterSeconds: [0.8, 1.4], exitSeconds: [0.4, 0.6] },
    mustHave: [
      "Ink lines that waver and overshoot, as if sketched with a pen",
      "Dark ink text on the warm paper",
      "Sparse color, used like colored pencil to pick out what matters",
    ],
    forbidden: ["White or light text", "Glowing, saturated or neon colors"],
    knownFailures: [
      {
        failure: "Light text from the dark styles, which disappears on paper",
        fix: "Leave text in the style's default ink color, or use the primary or secondary roles",
      },
      {
        failure: "Exact shapes that look printed rather than sketched",
        fix: "Wrap shapes in wobble() and draw boxes with sketch_rect()",
      },
    ],
    helpers: HAND_HELPERS,
    example: `arrow = wobble(Arrow(LEFT * 2, RIGHT * 2, color=self.palette.secondary), seed=3)
note = jitter_text(Text("first guess", font_size=36), seed=4).next_to(arrow, UP)`,
    allowBluePurple: false,
  },
  pixel: {
    id: "pixel",
    name: "Pixel",
    summary:
      "A retro video game screen: blocky shapes snapped to a coarse pixel grid in neon colors on near-black, with monospaced text",
    suitedFor:
      "computing, games, algorithms, networks and playful topics for younger audiences",
    palette: {
      background: "#12101C",
      text: "#F8F8F2",
      primary: "#50FA7B",
      secondary: "#8BE9FD",
      accent: "#FFB86C",
      highlight: "#FF5555",
      muted: "#6272A4",
    },
    font: "DejaVu Sans Mono",
    strokeWidth: 6,
    texture: "none",
    grain: false,
    timing: { enterSeconds: [0.4, 0.8], exitSeconds: [0.25, 0.4] },
    mustHave: [
      "Shapes snapped to the pixel grid, with stepped rather than smooth edges",
      "Quick, snappy motion, with rate_func=linear or rate_functions.ease_out_sine",
      "Neon colors on the dark background",
    ],
    forbidden: ["Smooth curves left unsnapped", "Soft gradients or textures"],
    knownFailures: [
      {
        failure: "Circles and curves that stay smooth, breaking the pixel look",
        fix: "Pass shapes through snap_to_grid(), or build them from pixel_block()",
      },
    ],
    helpers: [
      "`from styles.pixel import snap_to_grid, pixel_block, CELL`",
      "`snap_to_grid(mobject)` rounds a shape's points to the CELL-sized pixel grid",
      "`pixel_block(columns, rows, color=...)` builds a filled block of square pixels",
    ],
    example: `ball = snap_to_grid(Circle(radius=1, color=self.palette.primary))
paddle = pixel_block(6, 1, color=self.palette.secondary).to_edge(DOWN)`,
    allowBluePurple: false,
  },
  minimal: {
    id: "minimal",
    name: "Minimal",
    summary:
      "An upscale editorial look: off-white Inter type and fine lines on deep charcoal, with one muted champagne " +
      "accent, generous space and quiet, eased motion",
    suitedFor:
      "talking-head edits, product launches, business, interviews and any video that should feel premium",
    palette: {
      background: "#141414",
      text: "#F2EFE9",
      primary: "#C8B48C",
      secondary: "#8C8C86",
      accent: "#E6DCC8",
      highlight: "#C8B48C",
      muted: "#5E5E5A",
    },
    font: "Inter",
    strokeWidth: 2,
    texture: "none",
    grain: false,
    timing: { enterSeconds: [0.6, 1], exitSeconds: [0.3, 0.5] },
    mustHave: [
      "Generous empty space, with one idea on screen at a time",
      "Fine lines and regular-weight type in off-white, with the champagne accent on only the one thing that matters",
      "Slow, eased fades and short slides",
    ],
    forbidden: [
      "More than one accent color on screen at once",
      "Bold saturated fills, glows, bounces or particle flourishes",
    ],
    knownFailures: [
      {
        failure: "A busy frame that fills every corner",
        fix: "Show only what the narration needs right now, and leave the rest of the frame empty",
      },
      {
        failure: "Bold or all-caps type everywhere, which shouts",
        fix: "Set text in regular weight and sentence case, saving size and the accent for emphasis",
      },
    ],
    helpers: [],
    example: `rule = Line(LEFT * 2, RIGHT * 2, color=self.palette.primary)
label = Text("Revenue", font_size=40).next_to(rule, UP, buff=0.3)`,
    allowBluePurple: false,
  },
};
