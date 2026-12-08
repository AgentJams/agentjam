import {
  BAKEOFF_CANDIDATES,
  DEFAULT_STYLE_ID,
  MANIM_COLOR_NAMES,
  STYLE_IDS,
  STYLE_PACKS,
} from "./constants.js";
import type {
  Candidates,
  PromptSection,
  SandboxStyle,
  StillScores,
  StyleId,
  StylePack,
  StyleScore,
  StyleSelection,
} from "./types.js";

export const sandboxStyle = ({
  id,
  palette,
  font,
  strokeWidth,
  texture,
}: StylePack): SandboxStyle => ({ id, palette, font, strokeWidth, texture });

/**
 * Adds a style's description to a prompt section, verbatim, so every model that draws or judges a
 * scene works from the same definition of the look.
 *
 * @param section The prompt section to add the style's subsections to.
 * @param pack The style.
 */
export const styleBlock = (section: PromptSection, pack: StylePack): void => {
  section
    .subsection(`Art Style: ${pack.name}`, (subsection) => {
      subsection
        .text(`${pack.summary}.`)
        .unorderedList(
          "Its colors, available in a scene as `self.palette.<role>`, which NarratedScene also uses as the defaults for text and shapes:",
          (roles) => {
            Object.entries(pack.palette).forEach(([role, color]) =>
              roles.bullet(`${role}: ${color}`),
            );
          },
        );
    })
    .subsection(`${pack.name} Signature Traits`, (subsection) => {
      subsection
        .unorderedList("Every frame must have:", (traits) => {
          pack.mustHave.forEach((trait) => traits.bullet(trait));
        })
        .unorderedList("Never use:", (traits) => {
          pack.forbidden.forEach((trait) => traits.bullet(trait));
        });
    })
    .subsection(`${pack.name} Known Failures`, (subsection) => {
      subsection.unorderedList(
        "Avoid the ways this style usually goes wrong:",
        (failures) => {
          pack.knownFailures.forEach(({ failure, fix }) =>
            failures.bullet(`${failure}. Instead: ${fix}`),
          );
        },
      );
    });
};

export const isStyleId = (id: string): id is StyleId =>
  STYLE_IDS.some((styleId) => styleId === id);

const uniqueStyleIds = (ids: StyleId[]) => [...new Set(ids)];

export const pickCandidates = ({ candidates }: Candidates): StyleId[] =>
  uniqueStyleIds([
    ...candidates.map(({ styleId }) => styleId),
    DEFAULT_STYLE_ID,
    ...STYLE_IDS,
  ]).slice(0, BAKEOFF_CANDIDATES);

export const rankStills = (rendered: StyleId[], { scores }: StillScores) => {
  const ranked: StyleScore[] = rendered.map((styleId) => {
    const scored = scores.find((score) => score.styleId === styleId);

    return {
      styleId,
      score: scored?.score ?? 0,
      reason: scored?.reason ?? "Not scored",
    };
  });

  const winner = ranked.reduce<StyleScore | undefined>(
    (best, candidate) =>
      !best || candidate.score > best.score ? candidate : best,
    undefined,
  );

  return { ranked, winner: winner?.styleId };
};

export const paletteIssues = (code: string, pack: StylePack) => {
  const palette = new Set(
    Object.values(pack.palette).map((color) => color.toLowerCase()),
  );

  const strangers = [
    ...new Set(
      (code.match(/#[0-9a-fA-F]{6}\b/g) ?? []).filter(
        (color) => !palette.has(color.toLowerCase()),
      ),
    ),
  ];

  const named = [...new Set(code.match(MANIM_COLOR_NAMES) ?? [])];

  return [
    ...(strangers.length
      ? [
          `The colors ${strangers.join(", ")} aren't in the ${pack.name} palette. Use self.palette roles instead`,
        ]
      : []),
    ...(named.length
      ? [
          `The code uses Manim's named colors ${named.join(", ")}. Use self.palette roles instead, so the scene keeps the ${pack.name} style`,
        ]
      : []),
  ];
};

export const requestedStyle = (styleId: StyleId): StyleSelection => ({
  pack: STYLE_PACKS[styleId],
  source: "requested",
  candidates: [],
  starterCode: undefined,
  stills: [],
});

export const chooseStyle = (
  selection: StyleSelection,
  styleId: StyleId,
): StyleSelection => ({
  ...selection,
  pack: STYLE_PACKS[styleId],
  source: "chosen",
  starterCode: selection.stills.find((still) => still.styleId === styleId)
    ?.code,
});
