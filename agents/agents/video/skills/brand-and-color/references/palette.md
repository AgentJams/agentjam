# Building the palette

The requester's colours are fixed. What is yours to decide is which role each plays, and what fills the roles they left open.

## From what was given

### One colour

It is the accent. Ink and surface are black and white, chosen by the footage:

- Dark or mid-toned footage: `--ink: #ffffff; --surface: #000000`. Light text over the picture, dark panels.
- Bright, airy footage or a light look: `--ink: #000000; --surface: #ffffff`. Dark text on light panels.

### Two colours

Usually an accent and a text or background colour. Give the brighter, more saturated one `--accent`. If the other is very light or very dark, it is ink or surface, and black or white fills the role that remains.

- An accent and white ("orange and white"): accent, white ink, and a black surface. Titles in white with one word in the accent, panels in black at high opacity, lines and dots in the accent.
- An accent and a dark colour ("teal and navy"): accent, the dark colour as surface, white ink.
- Two saturated colours ("purple and yellow"): one is `--accent`, the other `--accent-2`, with black and white for ink and surface. Use them apart, not side by side in equal amounts.

### Three or more

Assign by what the requester said each is for. Without that: the most saturated is the accent, the lightest and the darkest are ink and surface (whichever way round suits the footage), and the rest are `--extra` tokens used sparingly, for a second series in a chart or a secondary highlight.

### None

Keep the defaults, or take a cue from the footage and the feel: a colour from the speaker's surroundings as the accent, with black and white. Don't build a rainbow.

## Light look or dark look

- **Dark** (dark surface, light ink) sits naturally over most footage, feels cinematic and tech, and makes a bright accent glow.
- **Light** (light surface, dark ink) feels clean, editorial and friendly. Light panels over footage need solid fills, since a pale transparent panel over a busy picture is hard to read.

Choose one for the whole video. If the brand's own materials are light, go light.

## Proportions

Per frame of graphics: most of the area surface or footage, a third ink at most, a tenth accent at most. A full-frame cover in the accent colour is a statement. Use it once, for the one moment that deserves it.

## Tints and shades

Only by transparency, so every painted colour is still a token:

```css
border: 2px solid color-mix(in srgb, var(--ink) 18%, transparent);     /* a hairline */
background: color-mix(in srgb, var(--surface) 90%, transparent);       /* a panel over footage */
background: color-mix(in srgb, var(--accent) 16%, transparent);        /* a tinted chip */
color: color-mix(in srgb, var(--ink) 72%, transparent);                /* secondary text */
```

Over a solid surface, a transparent tint looks like a mixed colour and passes the check. Mixing two tokens directly (`color-mix(in srgb, var(--accent), var(--surface))`) makes a colour that isn't a token and fails.

Gradients run between a token and its own transparency, or between two tokens the brand uses together. A gradient through colours that aren't tokens fails.

## Contrast

- Text needs to stand out clearly from what is behind it: light ink on a dark surface or the reverse.
- An accent is often mid-toned. It is strong for large type, shapes and strokes, and weak for small text. Keep small text in ink.
- Text on an accent-coloured block: whichever of black, white or the surface colour reads best. Check by looking.
- Two tokens of similar brightness shouldn't carry text and background between them.

## Checking

`vid check <id>` names any colour on the page that isn't a token, with the element that has it. The usual causes:

- A hex typed into the page instead of `var(--token)`.
- A library's default colour: a Rough.js stroke, a D3 axis, an SVG without `fill` (which is black, and allowed, but rarely intended).
- Two tokens mixed.
- A colour keyword such as `gray` or `red`.
