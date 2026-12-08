import { phraseTakes } from "../guidance/utils.js";
import { STUDIO_FONTS } from "../sandbox/constants.js";
import {
  ANCHOR_ORDER_SLACK_SECONDS,
  COLOR_ROLES,
  DEFAULT_COLORS,
  DEFAULT_FONTS,
  FONT_ROLES,
  MAX_DIRECTIONS,
  NAMED_COLORS,
  SAFE_MARGIN_PX,
  UNTIMED_ANCHOR_SECONDS,
} from "./constants.js";
import {
  ledgerSchema,
  type Amendment,
  type Brief,
  type BriefTheme,
  type Direction,
  type Footage,
  type Ledger,
  type LedgerChanges,
  type LedgerFinding,
  type LedgerRow,
  type Span,
  type SpokenLineTakes,
  type Theme,
  type ThemeColor,
  type ThemeFont,
} from "./types.js";

const HEX_DIGITS = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;
const EXPECTATION_SYNTAX = /[|@]/g;

const rounded = (seconds: number) => Math.round(seconds * 100) / 100;

const span = ({ start, end }: Span): Span => ({
  start: rounded(start),
  end: rounded(end),
});

export const hexColor = (text: string) => {
  const written = text.trim().toLowerCase();
  const digits = HEX_DIGITS.exec(written)?.[1];

  if (digits === undefined) return NAMED_COLORS[written];

  const hex =
    digits.length === 3
      ? Array.from(digits, (digit) => digit + digit).join("")
      : digits;

  return `#${hex}`;
};

export const studioFont = (family: string) =>
  STUDIO_FONTS.find(
    (font) => font.family.toLowerCase() === family.trim().toLowerCase(),
  )?.family;

export const toTheme = ({ colors, fonts, pace, tone }: BriefTheme): Theme => {
  const read = colors.flatMap(({ role, hex, use }): ThemeColor[] => {
    const color = hexColor(hex);

    return color === undefined ? [] : [{ role, hex: color, use: use.trim() }];
  });

  return {
    colors: read.filter(
      ({ hex }, index) =>
        read.findIndex((color) => color.hex === hex) === index,
    ),
    fonts: FONT_ROLES.flatMap((role): ThemeFont[] => {
      const asked = fonts.find((font) => font.role === role);

      return asked
        ? [
            {
              role,
              family: studioFont(asked.family) ?? DEFAULT_FONTS[role],
              requested: asked.family.trim(),
            },
          ]
        : [];
    }),
    pace: pace?.trim() || null,
    tone: tone?.trim() || null,
  };
};

const colorTokens = ({ colors }: Theme) =>
  COLOR_ROLES.flatMap((role) => {
    const asked = colors
      .filter((color) => color.role === role)
      .map(({ hex }) => hex);

    const values =
      asked.length === 0 && role !== "extra" ? [DEFAULT_COLORS[role]] : asked;

    return values.map(
      (hex, index) =>
        `  --${role}${index === 0 ? "" : `-${index + 1}`}: ${hex};`,
    );
  });

export const tokensCss = (theme: Theme) =>
  // INVARIANT: every colour in the theme is in the stylesheet, which `vid check` requires.
  [
    ":root {",
    ...colorTokens(theme),
    ...FONT_ROLES.map(
      (role) =>
        `  --font-${role}: "${theme.fonts.find((font) => font.role === role)?.family ?? DEFAULT_FONTS[role]}";`,
    ),
    `  --safe: ${SAFE_MARGIN_PX}px;`,
    "}",
    "",
  ].join("\n");

const keptSpan = ({ start, end }: Span, { keep }: Footage): Span | null => {
  const kept = keep.reduce<{ elapsed: number; spans: Span[] }>(
    ({ elapsed, spans }, [keepStart, keepEnd]) => {
      const from = Math.max(start, keepStart);
      const to = Math.min(end, keepEnd);

      const piece =
        to > from
          ? [
              {
                start: elapsed + from - keepStart,
                end: elapsed + to - keepStart,
              },
            ]
          : [];

      return {
        elapsed: elapsed + keepEnd - keepStart,
        spans: [...spans, ...piece],
      };
    },
    { elapsed: 0, spans: [] },
  ).spans;

  return kept.length === 0
    ? null
    : span({ start: kept[0]!.start, end: kept.at(-1)!.end });
};

const timeSpan = ({ start, end }: Direction["anchor"], footage: Footage) => {
  if (start === null) return null;

  return keptSpan(
    {
      start,
      end: end !== null && end > start ? end : start + UNTIMED_ANCHOR_SECONDS,
    },
    footage,
  );
};

const placedRow = (
  row: LedgerRow,
  footage: Footage,
  after: number,
): LedgerRow => {
  const { anchor } = row;

  switch (anchor.kind) {
    case "video":
      return {
        ...row,
        takes: [],
        span: { start: 0, end: rounded(footage.durationSeconds) },
      };

    case "time":
      return { ...row, takes: [], span: timeSpan(anchor, footage) };

    case "phrase": {
      const takes = phraseTakes(anchor.quote ?? "", footage);
      const best = takes.toSorted((a, b) => b.score - a.score)[0];

      const next =
        takes.find(
          ({ start }) => start >= after - ANCHOR_ORDER_SLACK_SECONDS,
        ) ?? best;

      return { ...row, takes: takes.map(span), span: next ? span(next) : null };
    }

    default: {
      const unhandled: never = anchor.kind;
      throw new Error(`Unhandled anchor kind: ${String(unhandled)}`);
    }
  }
};

const placedRows = (rows: LedgerRow[], footage: Footage) =>
  rows.reduce<{ after: number; placed: LedgerRow[] }>(
    ({ after, placed }, row) => {
      const next = placedRow(row, footage, after);

      return {
        after:
          next.anchor.kind === "phrase" && next.span ? next.span.start : after,
        placed: [...placed, next],
      };
    },
    { after: 0, placed: [] },
  ).placed;

const openRow = (
  { words, check, anchor, onScreenText, together }: Direction,
  number: number,
): LedgerRow => ({
  id: `d${number}`,
  words,
  check,
  anchor,
  span: null,
  takes: [],
  texts: onScreenText
    .map((text) => text.replace(EXPECTATION_SYNTAX, " ").trim())
    .filter(Boolean),
  together,
  shots: [],
  verdict: "open",
  note: null,
});

const lineTakes = (lines: string[], footage: Footage): SpokenLineTakes[] =>
  lines.map((text) => ({ text, takes: phraseTakes(text, footage).map(span) }));

export const placeLedger = (ledger: Ledger, footage: Footage): Ledger => ({
  ...ledger,
  lines: lineTakes(
    ledger.lines.map(({ text }) => text),
    footage,
  ),
  rows: placedRows(ledger.rows, footage),
});

export const toLedger = (
  instructions: string,
  brief: Brief,
  footage: Footage,
): Ledger =>
  placeLedger(
    {
      instructions,
      theme: toTheme(brief.theme),
      lines: brief.lines.map((text) => ({ text, takes: [] })),
      rows: brief.directions
        .slice(0, MAX_DIRECTIONS)
        .map((direction, index) => openRow(direction, index + 1)),
    },
    footage,
  );

const amendedTheme = (earlier: Theme, now: Theme): Theme => {
  const colors = [
    ...earlier.colors.filter(
      ({ role }) =>
        role === "extra" || !now.colors.some((color) => color.role === role),
    ),
    ...now.colors,
  ];

  return {
    colors: colors.filter(
      ({ hex }, index) =>
        colors.findIndex((color) => color.hex === hex) === index,
    ),
    fonts: FONT_ROLES.flatMap(
      (role) =>
        now.fonts.find((font) => font.role === role) ??
        earlier.fonts.find((font) => font.role === role) ??
        [],
    ),
    pace: now.pace ?? earlier.pace,
    tone: now.tone ?? earlier.tone,
  };
};

export const amendLedger = (
  ledger: Ledger,
  amendment: Amendment,
  footage: Footage,
): Ledger => {
  const kept = ledger.rows.filter(({ id }) => !amendment.retired.includes(id));

  const next =
    Math.max(0, ...ledger.rows.map(({ id }) => Number(id.slice(1)))) + 1;

  const added = amendment.directions
    .slice(0, Math.max(0, MAX_DIRECTIONS - kept.length))
    .map((direction, index) => openRow(direction, next + index));

  return {
    ...ledger,
    theme: amendedTheme(ledger.theme, toTheme(amendment.theme)),
    lines:
      amendment.lines.length > 0
        ? lineTakes(amendment.lines, footage)
        : ledger.lines,
    rows: [...placedRows(kept, footage), ...placedRows(added, footage)],
  };
};

export const ledgerChanges = (
  before: Ledger,
  after: Ledger,
): LedgerChanges => ({
  added: after.rows.filter(
    ({ id }) => !before.rows.some((row) => row.id === id),
  ),
  retired: before.rows.filter(
    ({ id }) => !after.rows.some((row) => row.id === id),
  ),
});

export const assignShots = (
  ledger: Ledger,
  shots: { id: string; directions: string[] }[],
): Ledger => ({
  ...ledger,
  rows: ledger.rows.map((row) => {
    const carrying = shots
      .filter(({ directions }) => directions.includes(row.id))
      .map(({ id }) => id);

    const rebuilt = shots.some(({ id }) => row.shots.includes(id));

    return carrying.length === 0 && !rebuilt
      ? row
      : {
          ...row,
          shots: [...new Set([...row.shots, ...carrying])],
          verdict: "open",
          note: null,
        };
  }),
});

export const reopenRows = (
  ledger: Ledger,
  changedShots: string[],
  footageChanged: boolean,
): Ledger => ({
  ...ledger,
  rows: ledger.rows.map((row) => {
    const anything = footageChanged || changedShots.length > 0;

    const stale =
      footageChanged ||
      (row.shots.length === 0
        ? anything
        : row.shots.some((id) => changedShots.includes(id)));

    return stale && row.verdict !== "open"
      ? { ...row, verdict: "open", note: null }
      : row;
  }),
});

export const judgeRows = (
  ledger: Ledger,
  findings: LedgerFinding[],
): Ledger => ({
  ...ledger,
  rows: ledger.rows.map((row) => {
    const finding = findings.find(({ id }) => id === row.id);

    return finding
      ? {
          ...row,
          verdict: finding.pass ? "pass" : "fail",
          note: finding.note.trim() || null,
        }
      : row;
  }),
});

export const unmetRows = ({ rows }: Ledger) =>
  rows.filter(({ verdict }) => verdict !== "pass");

export const expectations = ({ texts, together }: LedgerRow) =>
  together && texts.length > 0 ? [texts.join("|")] : texts;

const anchorNote = ({ anchor, span: placed, takes }: LedgerRow) => {
  const at = placed
    ? `${placed.start.toFixed(2)}-${placed.end.toFixed(2)}s`
    : "not placed";

  const others = takes
    .filter(({ start }) => start !== placed?.start)
    .map(({ start, end }) => `${start.toFixed(2)}-${end.toFixed(2)}s`);

  switch (anchor.kind) {
    case "video":
      return "the whole video";

    case "time":
      return placed
        ? `${at}, from the times the requester gave`
        : "the requester's times were cut from the base";

    case "phrase":
      return `${at}, on "${anchor.quote ?? ""}"${others.length > 0 ? `, also said at ${others.join(", ")}` : ""}`;

    default: {
      const unhandled: never = anchor.kind;
      throw new Error(`Unhandled anchor kind: ${String(unhandled)}`);
    }
  }
};

export const ledgerLines = ({ rows }: Pick<Ledger, "rows">) =>
  rows.map((row) =>
    [
      `${row.id} [${row.verdict}] "${row.words}"`,
      `must show: ${row.check}`,
      `where: ${anchorNote(row)}`,
      ...(row.texts.length > 0
        ? [
            `text on screen${row.together ? ", all at once" : ""}: ${row.texts.map((text) => `"${text}"`).join(", ")}`,
          ]
        : []),
      ...(row.shots.length > 0 ? [`shots: ${row.shots.join(", ")}`] : []),
      ...(row.note ? [`note: ${row.note}`] : []),
    ].join("; "),
  );

export const themeLines = ({ colors, fonts, pace, tone }: Theme) => [
  ...colors.map(
    ({ role, hex, use }) => `Colour ${hex} as ${role}${use ? `: ${use}` : ""}`,
  ),
  ...fonts.map(({ role, family, requested }) =>
    family.toLowerCase() === requested.toLowerCase()
      ? `Font ${family} for ${role} type`
      : `Font for ${role} type: the requester asked for ${requested}, which the studio doesn't have, so pick the closest from \`vid fonts\``,
  ),
  ...(pace ? [`Pace: ${pace}`] : []),
  ...(tone ? [`Tone: ${tone}`] : []),
];

export const briefJson = ({ instructions, theme, lines, rows }: Ledger) =>
  `${JSON.stringify({ instructions, theme, lines, directions: rows }, null, 1)}\n`;

export const ledgerFromJson = (text: string): Ledger | undefined => {
  try {
    const { directions, ...others } = JSON.parse(text) as Record<
      string,
      unknown
    >;

    return ledgerSchema.parse({ ...others, rows: directions });
  } catch {
    return undefined;
  }
};
