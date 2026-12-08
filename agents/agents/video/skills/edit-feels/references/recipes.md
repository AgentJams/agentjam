# Feel recipes

Each recipe is a starting set of choices. Fonts apply only when the requester gave none. Colours are always theirs; the recipe says how to use them.

## Clean and modern

For: minimal, sleek, premium, upscale, product launches, founders.

- **Fonts**: Inter, Geist or Manrope for both roles, heavy for display and regular for body. Or Instrument Serif over Instrument Sans for a softer premium look.
- **Colour**: mostly ink on the footage, with thin scrims. The accent on one word or one hairline per frame. No filled cards unless the footage is busy.
- **Type**: large, sentence case, tight line height, generous margins. Few words.
- **Motion**: arrivals 0.45 to 0.6 s on `expo.out` or `power4.out`. Words rise from a mask or resolve from a blur. No overshoot. Exits 0.25 s on `power2.in`.
- **Treatments**: titles behind the speaker, quiet lower-left overlays, covers on a flat surface with one idea each.
- **Camera**: a slow push of 3 to 5% across a long sentence. A punch-in at most once or twice.
- **Transitions**: a clean wipe or a dip through the surface colour. Never a spin or a glitch.
- **Captions**: small, sentence case, two lines at most, the current word in ink and the rest slightly dimmed. Or none.
- **Cutting**: remove retakes and long pauses, and leave natural breaths.

## Bold and energetic

For: punchy, high-energy, social, short-form, hooks, hype.

- **Fonts**: Anton, Bebas Neue, League Gothic or Archivo Black for display, with Inter for body.
- **Colour**: big blocks of the accent. Accent-coloured covers. Ink in capitals on the accent, or accent words in a line of ink.
- **Type**: capitals, as large as the frame allows, two to four words at a time. Tight tracking and a line height near 0.9.
- **Motion**: arrivals 0.25 to 0.35 s on `expo.out`. Words slam in from 130% scale, labels pop with `back.out(1.6)`. Exits 0.15 to 0.2 s. Stagger 0.05 to 0.08 s.
- **Treatments**: big titles behind the speaker, label fields, full-frame colour floods, word-by-word captions.
- **Camera**: punch-ins of 10 to 15% on key words, released on the next sentence. Up to one every 5 to 8 seconds.
- **Transitions**: hard cuts, colour floods, pushes. Fast.
- **Captions**: large, capitals, three or four words at a time, the current word in the accent.
- **Cutting**: tight. Cut every pause over 0.3 s, and every filler.

## Playful

For: fun, whimsical, friendly, quirky, children, lifestyle.

- **Fonts**: Syne, Bricolage Grotesque or Nunito (heavy) for display, with Nunito or DM Sans. Caveat or Permanent Marker for hand-written asides.
- **Colour**: the accent and any extra colours used freely across shapes and stickers. Solid, friendly blocks.
- **Type**: mixed sizes, a slight tilt on a word or a badge (2 to 4 degrees), sentence case or all lowercase.
- **Motion**: arrivals 0.4 to 0.5 s with `back.out(1.7)` or `elastic.out(1, 0.6)`, once, then still. Things pop from their anchor, wiggle once, draw on by hand.
- **Treatments**: labels around the speaker, hand-drawn arrows and circles (Rough.js with a seed), sticker-like badges.
- **Camera**: quick punch-ins on jokes and reactions.
- **Transitions**: an iris, a push, a wipe with a soft edge.
- **Captions**: rounded, medium, the current word popping slightly in the accent.
- **Cutting**: lively, with room for a beat after a joke.

## Cinematic

For: calm, moody, film-like, elegant, emotional, brand films.

- **Fonts**: Playfair Display, Instrument Serif or EB Garamond for display, with Inter or Instrument Sans (light). Or a light sans in wide-spaced capitals.
- **Colour**: ink only, mostly. The accent as a thin line or a single word. A dim or a tint over the footage for depth.
- **Type**: small to medium, wide letter spacing on capitals (0.15 to 0.3 em), centred low or tucked in a corner. Very few words.
- **Motion**: arrivals 0.8 to 1.2 s on `power2.out`, fading with a slight blur or a letter-spacing settle. Exits 0.5 to 0.6 s. No overshoot, no pops.
- **Treatments**: speaker alone for long stretches, a blurred plate behind titles, sparse covers on a dark surface.
- **Camera**: a slow drift or push across the whole shot, 3 to 6%, `none` or `power1.inOut`. No punch-ins.
- **Transitions**: a dip to the surface colour, a long cross-fade into a cover.
- **Captions**: small, sentence case, steady, or none.
- **Cutting**: long takes. Keep pauses that carry feeling.

## Corporate and clear

For: professional, trustworthy, explainers, internal updates, B2B.

- **Fonts**: Montserrat, Poppins or Plus Jakarta Sans (bold) for display, with Inter, Open Sans or Roboto.
- **Colour**: solid surface panels with ink text, the accent for the key number, the active item and rules.
- **Type**: medium sizes, sentence case, clear hierarchy: heading, one line of support.
- **Motion**: arrivals 0.5 s on `power3.out`, sliding a short way from their own side with a fade. Exits 0.3 s on `power2.in`. Even stagger of 0.1 s.
- **Treatments**: lower thirds, side panels with bullet points that land as said, clean charts and flow diagrams as covers.
- **Camera**: none, or one gentle push.
- **Transitions**: a wipe or a slide. Consistent every time.
- **Captions**: medium, sentence case, on a surface band.
- **Cutting**: even. Remove mistakes and dead air.

## Editorial and documentary

For: journalistic, thoughtful, essay, interview, magazine.

- **Fonts**: Fraunces, DM Serif Display or Playfair Display for display, with Inter or DM Sans. IBM Plex Mono for dates, sources and labels.
- **Colour**: ink and surface, with the accent as a highlighter behind a phrase or an underline.
- **Type**: headline and standfirst, quotes set large in the serif, small capitals or mono for labels.
- **Motion**: arrivals 0.5 to 0.7 s on `power3.out`. Lines rise one at a time, a highlighter sweeps behind the key phrase, rules draw. No overshoot.
- **Treatments**: pull quotes beside the speaker, name and role lower thirds, numbered chapters, charts with a clear source line.
- **Camera**: slow pushes during important statements.
- **Transitions**: hard cuts, or a wipe on a rule line.
- **Captions**: small, sentence case, plain.
- **Cutting**: measured. Let a statement land before moving on.

## Tech and developer

For: technical, product demos, engineering, start-up launches, AI.

- **Fonts**: Space Grotesk, Sora or Geist for display, with Inter. JetBrains Mono or IBM Plex Mono for labels, code and numbers. Unbounded for a futuristic headline.
- **Colour**: a dark surface, ink at full and at 60% for hierarchy, the accent for the live element: a cursor, a connection, the current node.
- **Type**: mono labels in small capitals, tabular numbers, short technical words.
- **Motion**: arrivals 0.3 to 0.45 s on `power4.out`. Text types on or scrambles into place, lines draw between nodes, grids and dots fade in behind. Exits 0.2 s.
- **Treatments**: flow diagrams, labelled architecture, code or terminal panels, counters, label fields around the speaker.
- **Camera**: punch-ins on the detail being discussed.
- **Transitions**: a wipe along a grid line, a scale through.
- **Captions**: mono or grotesque, medium, the current word in the accent.
- **Cutting**: brisk.

## When the words don't match a recipe

Translate the adjectives one at a time:

| They say | It changes |
| --- | --- |
| warm, human, soft | A serif or rounded display, longer eases, softer scrims |
| sharp, crisp, precise | A grotesque or mono, shorter durations, hard edges, no blur |
| loud, big, in your face | Larger type, accent blocks, slams and punch-ins |
| quiet, subtle, understated | Smaller type, fewer graphics, fades, no camera punches |
| fast, snappy, quick | Shorter durations and holds, tighter cuts |
| slow, relaxed, breathing | Longer holds, fewer shots, pauses kept |
| premium, luxury, high-end | More empty space, fewer colours, serif or light sans, slow confident motion |
| fun, light, cheeky | Overshoot, tilt, hand-drawn marks, more colour |
| serious, credible | No overshoot, even rhythm, solid panels, sentence case |
