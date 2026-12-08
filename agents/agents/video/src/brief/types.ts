import { z } from "zod";
import type { Spoken } from "../guidance/types.js";
import {
  ANCHOR_KINDS,
  COLOR_ROLES,
  FONT_ROLES,
  ROW_ID,
  VERDICTS,
} from "./constants.js";

export const briefSchema = z.object({
  theme: z
    .object({
      colors: z
        .array(
          z.object({
            role: z
              .enum(COLOR_ROLES)
              .describe(
                "accent for the brand's main colour, ink for the colour of text, surface for the colour of panels " +
                  "and backgrounds, and extra for any other colour",
              ),
            hex: z
              .string()
              .describe('The colour as six hex digits, such as "#ee8148"'),
            use: z
              .string()
              .describe(
                "What the requester says the colour is for, in their words, or empty",
              ),
          }),
        )
        .describe("Every colour the requester asks for, and none they don't"),
      fonts: z
        .array(
          z.object({
            role: z
              .enum(FONT_ROLES)
              .describe(
                "display for headlines and big type, body for everything else",
              ),
            family: z
              .string()
              .describe("The font family's name, as the requester wrote it"),
          }),
        )
        .describe("Every font the requester asks for, and none they don't"),
      pace: z
        .string()
        .nullable()
        .describe(
          "How fast the edit should feel, in the requester's words, or null",
        ),
      tone: z
        .string()
        .nullable()
        .describe(
          "The mood or style the requester asks for, in their words, or null",
        ),
    })
    .describe(
      "The look and feel the requester asks for across the whole video",
    ),
  lines: z
    .array(z.string())
    .describe(
      "What the speaker says, one sentence per line in order, with every direction taken out. Empty when no " +
        "document holds the words the speaker read",
    ),
  directions: z
    .array(
      z.object({
        words: z
          .string()
          .describe(
            "The direction in the requester's own words, copied exactly",
          ),
        check: z
          .string()
          .describe(
            "What someone watching the finished video must see or hear for the direction to be met, as one " +
              "statement that can be judged from frames of the video",
          ),
        anchor: z
          .object({
            kind: z
              .enum(ANCHOR_KINDS)
              .describe(
                "phrase when the direction belongs to words the speaker says, time when the requester gave " +
                  "times, and video when it holds for the whole video",
              ),
            quote: z
              .string()
              .nullable()
              .describe(
                "For a phrase, the spoken words being said while the direction applies, copied exactly from the " +
                  "script or the instructions. Otherwise null",
              ),
            start: z
              .number()
              .nullable()
              .describe(
                "For a time, the second of the video it starts at. Otherwise null",
              ),
            end: z
              .number()
              .nullable()
              .describe(
                "For a time, the second of the video it ends at. Otherwise null",
              ),
          })
          .describe("Where in the video the direction applies"),
        onScreenText: z
          .array(z.string())
          .describe(
            "Each piece of text the direction says must appear on screen, exactly as it must read, one entry " +
              "per piece. Empty when the direction names no text",
          ),
        together: z
          .boolean()
          .describe(
            "Whether every piece of onScreenText must be on screen at the same moment, rather than one after another",
          ),
      }),
    )
    .describe(
      "Everything the requester asks to be shown or done, in the order it is written",
    ),
});

export type Brief = z.infer<typeof briefSchema>;

export type BriefTheme = Brief["theme"];

export type Direction = Brief["directions"][number];

/** What a later request changes of a ledger: the brief of what it adds, and the rows it withdraws. */
export const amendmentSchema = briefSchema.extend({
  retired: z
    .array(z.string())
    .describe(
      "The ids of the earlier directions the requester now withdraws or asks to be replaced by something else. " +
        "A direction they leave alone, or only ask to be done better, is not retired",
    ),
});

export type Amendment = z.infer<typeof amendmentSchema>;

const spanSchema = z.object({ start: z.number(), end: z.number() });

export type Span = z.infer<typeof spanSchema>;

/** The footage the edit is built on: the spans of the source it keeps, and what is said in them. */
export interface Footage extends Spoken {
  durationSeconds: number;
  keep: [start: number, end: number][];
}

const themeSchema = z.object({
  colors: z.array(
    z.object({ role: z.enum(COLOR_ROLES), hex: z.string(), use: z.string() }),
  ),
  fonts: z.array(
    z.object({
      role: z.enum(FONT_ROLES),
      family: z.string(),
      requested: z.string(),
    }),
  ),
  pace: z.string().nullable(),
  tone: z.string().nullable(),
});

export type Theme = z.infer<typeof themeSchema>;

export type ThemeColor = Theme["colors"][number];

export type ThemeFont = Theme["fonts"][number];

const spokenLineTakesSchema = z.object({
  text: z.string(),
  takes: z.array(spanSchema),
});

export type SpokenLineTakes = z.infer<typeof spokenLineTakesSchema>;

export type Verdict = (typeof VERDICTS)[number];

/** One thing the requester asked for, tracked from the brief to the evidence that the video does it. */
export const ledgerRowSchema = z.object({
  id: z.string().regex(ROW_ID),
  words: z.string(),
  check: z.string(),
  anchor: briefSchema.shape.directions.element.shape.anchor,
  span: spanSchema.nullable(),
  takes: z.array(spanSchema),
  texts: z.array(z.string()),
  together: z.boolean(),
  shots: z.array(z.string()),
  verdict: z.enum(VERDICTS),
  note: z.string().nullable(),
});

export type LedgerRow = z.infer<typeof ledgerRowSchema>;

/** The requirement ledger, as the session holds it and as `project/brief.json` keeps it between edits. */
export const ledgerSchema = z.object({
  instructions: z.string(),
  theme: themeSchema,
  lines: z.array(spokenLineTakesSchema),
  rows: z.array(ledgerRowSchema),
});

export type Ledger = z.infer<typeof ledgerSchema>;

export interface LedgerFinding {
  id: string;
  pass: boolean;
  note: string;
}

/** The rows a later request added to a ledger and the rows it withdrew. */
export interface LedgerChanges {
  added: LedgerRow[];
  retired: LedgerRow[];
}
