# Legibility over footage

Footage is uneven and it moves. Type that reads on one frame can vanish on the next when the speaker shifts or the background brightens.

## Where to put type

1. In the room `kit.free` finds: beside the speaker's head, or above it.
2. Over the calmest part of that room: an even wall rather than a window, a shelf or a screen.
3. Inside the safe margin, `var(--safe)` from each edge.
4. Never across the face. Avoid the hands when the speaker gestures, and check more than one frame to find out.

Bottom-left and bottom-right are where lower thirds and captions conventionally sit, and the speaker's body often leaves them free. Dead centre belongs to the speaker.

## Ways to separate type from footage

From lightest to heaviest. Use the lightest that works.

### Shadow

A soft black shadow lifts light type off a mid-toned background. Two layers work better than one: a wide soft one and a tight dark one.

```css
text-shadow: 0 4px 22px rgba(0, 0, 0, 0.55), 0 1px 3px rgba(0, 0, 0, 0.6);
```

Enough for large heavy type and for captions. Not enough for small or thin type on a bright background.

### Gradient scrim

A gradient of the surface colour from one edge, fading to nothing. It darkens the area under the type without a visible box.

```css
#scrim { position: absolute; left: 0; right: 0; bottom: 0; height: 46%; background: linear-gradient(to top, color-mix(in srgb, var(--surface) 78%, transparent), transparent); }
```

Bring it in a few frames before the type and take it out with it. Use it for lower thirds and titles near an edge.

### Dim

A wash of the surface colour over the whole picture, or over the room only, at 0.3 to 0.5 opacity. Use it when graphics are spread across the frame, as with labels around the speaker.

### Panel

A solid or nearly solid card behind the type. It guarantees contrast whatever the footage does, and it suits anything with more than a few words: lists, charts, definitions.

```css
.panel { padding: 40px 48px; border-radius: 28px; background: color-mix(in srgb, var(--surface) 92%, transparent); border: 2px solid color-mix(in srgb, var(--ink) 14%, transparent); }
```

- A fully opaque panel can look stuck on. A little transparency, 88 to 94% opacity, ties it to the picture.
- `backdrop-filter: blur(24px)` behind a more transparent panel gives frosted glass. Over bright footage it needs a darker fill to keep contrast.
- Round the corners in proportion: a radius of about 5% of the panel's shorter side.
- Keep the panel off the speaker. A panel that covers a shoulder looks careless; pass `body: true` to `kit.free`, or move the speaker (`motion/references/camera.md`).

### Blurred or treated plate

When the background is too busy for anything else, soften it at the source with `vid plate`. See `plates.md`.

## Contrast and the tokens

- Light ink on a dark surface, or dark ink on a light one. Check which the theme gives you before choosing a scrim: a scrim of a light surface colour under light ink makes things worse.
- The accent colour is often mid-toned and weak for small text on footage. Use it for large words, bars, dots and strokes, and keep small text in ink.
- `vid check` warns with `contrast/contrast_aa_failure` when text is hard to read against what is behind it at a sampled moment. Treat that as a prompt to look at the frame.

## Size

On a 1080-pixel-tall frame: nothing below 28 px, labels and body text 34 to 48 px, sub-headings 52 to 72 px, headlines 90 px and up. Scale in proportion for other frame sizes. Most viewers are on a phone.

## Edges

- Keep even margins. Elements that almost line up look worse than ones that clearly don't.
- Align graphics to each other and to the frame, not to the speaker, who moves.
- Leave space between a graphic and the speaker's outline: 60 to 100 px on a 1080-pixel frame. Touching looks like a collision.
