---
name: brand-and-color
description: The video's colours and fonts. Completing tokens.css from the requester's theme, giving each colour a role, using the brand's colours exactly and nothing else, making shades without new colours, choosing and pairing the studio's fonts, and keeping type readable. Read before completing tokens.css and before styling any shot.
---

# Brand and colour

`tokens.css` is the one place colours and fonts are named. Every shot links it, and `vid check` refuses a shot that shows a colour or a font it doesn't name. That is how ten shots stay on brand without anyone policing them.

## The file

```css
:root {
  --accent: #ee8148;
  --ink: #ffffff;
  --surface: #101012;
  --font-display: "Montserrat";
  --font-body: "Inter";
  --safe: 96px;
}
```

It is written from the brief before you start: the requester's colours under the role each was read as, and a studio default for any role they left open. The director completes it before making shots, and nobody changes it after that, because every rendered shot depends on it.

| Token | Role |
| --- | --- |
| `--accent` | The brand's main colour. The one thing in each frame that should be noticed first: a key word, a highlight, a line, a bar |
| `--ink` | Text, and strokes that aren't emphasis |
| `--surface` | Panels, full-frame backgrounds, scrims and dims |
| `--extra`, `--extra-2`, ... | Any other colour the requester gave |
| `--font-display`, `--font-body` | Headlines, and everything else |
| `--safe` | The margin text keeps from the frame's edges |

## Completing it

1. **Keep every colour the requester gave, exactly.** Never adjust a brand hex to taste, and never drop one. `vid check` fails every shot if a brief colour is missing.
2. **Check the roles.** A colour the requester called "background" belongs in `--surface`; one they called "text" in `--ink`. Fix a role that was read wrong by moving the hex to the right token.
3. **Replace defaults that don't belong.** A role the brief left open holds a studio default: white ink, a yellow accent, a near-black surface. When the requester gave a palette, a default is a foreign colour. Fill the open role from what they gave, or with black or white, which are always allowed:
   - Accent and white given, nothing for surfaces: set `--surface` to `#000000`, or to the accent if panels should be in the brand colour.
   - Only an accent given: ink `#ffffff` and surface `#000000` over dark footage, or the reverse for a light look.
   - Nothing given: the defaults stand, or choose a palette that suits the footage and the feel.
4. **Add named tokens for more colours** when the requester gave more than three: `--accent-2`, or a name for its use such as `--positive`. Any `--name: #hex` in the file is a token.
5. **Choose the fonts.** If the requester named fonts the studio has, they are already set. Otherwise pick a pair from `vid fonts`. `references/fonts.md` groups them and suggests pairs.

Then `vid new` any shot and `vid check` it: a problem with the tokens shows up at once.

## Using colour

- **Mostly surface and ink, a little accent.** Roughly 60% of a graphic's area in the surface or left as footage, 30% ink, 10% accent. The accent works because it is rare.
- **One accent thing per frame.** One word, one bar, one stroke. When the brief says where the accent goes ("titles in orange"), that wins.
- **Shades without new colours.** Lighter and darker versions of a token are made with transparency: `color-mix(in srgb, var(--ink) 20%, transparent)`, or `opacity`. Mixing two tokens together makes a colour that isn't a token, and fails the check.
- **Black and white are always allowed**, for shadows, scrims and text.
- **Contrast.** Ink on surface must be easy to read: light on dark or dark on light. If the brand's two colours are close in brightness, use one of them with black or white for text.
- **Footage is part of the palette.** A graphic sits on real colours. Look at a frame before deciding whether panels are solid, and whether ink needs a scrim (`compositing/references/legibility.md`).

`references/palette.md` covers building a palette from one, two or three brand colours, and light and dark looks.

## Using type

- `var(--font-display)` for headlines, numbers and labels that shout. `var(--font-body)` for everything else.
- Two families at most, and a small set of sizes used consistently: one for headlines, one for sub-headings, one for body, one for small labels.
- Weight is contrast too. Pair a heavy headline with a regular body.
- Some display fonts have one weight. The starters set `font-synthesis: none`, so a weight the font lacks falls back to the one it has instead of a smeared imitation.
