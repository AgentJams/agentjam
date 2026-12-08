# Layouts

Each layout places every item before anything animates. Sizes are for a 1920 by 1080 frame; scale them for others.

## Labels around the speaker

`kit.slots` gives each label a left edge, a vertical centre and a width, in two columns that keep clear of the head and, lower down, the shoulders.

```js
const FRAME = { width: 1920, height: 1080, top: 170, bottom: 910 };
const slots = kit.slots(LABELS.length, FACE, FRAME);
```

```css
.slot { position: absolute; height: 0; display: flex; align-items: center; } /* centred on its top, without a transform */
.slot.left { justify-content: flex-end; }   /* right-aligned, towards the speaker */
.slot.right { justify-content: flex-start; }
```

Each label goes in a holder placed at its slot (`left: slot.x; top: slot.y; width: slot.w`), and the label inside the holder is what animates.

- To put every label on one side, shift the speaker (`motion/references/camera.md`) or pass a `FACE` box widened to the frame's edge on the other side.
- `top` and `bottom` set where the rows run. Keep the first row at or above the eyes and the last above the bottom fifth of the frame, where captions and lecterns live.
- Connectors from the speaker to each label usually add clutter. If the labels describe parts of something on screen, draw a short line from each label towards its part and stop short of it.
- Stagger the two columns so they don't arrive as mirror images: left top, right top, left middle, and so on, or simply in the order spoken.

## Row of cards

For three to five equal items: steps, features, options.

```css
#row { position: absolute; left: var(--safe); right: var(--safe); top: 38%; height: 34%; display: flex; gap: 32px; }
.card { flex: 1 1 0; display: flex; flex-direction: column; justify-content: center; gap: 12px; padding: 30px 34px; border-radius: 26px; }
```

Flexbox keeps the cards equal and the gaps even however many there are. With arrows between them, each arrow is a fixed-width flex item (`flex: 0 0 110px`), as in the flow starter.

## Two columns

A comparison: before and after, them and us, old and new.

```css
#versus { position: absolute; inset: 18% var(--safe); display: grid; grid-template-columns: 1fr 1fr; gap: 48px; }
.side { display: flex; flex-direction: column; gap: 22px; padding: 44px 48px; border-radius: 28px; }
.side.ours { border: 4px solid var(--accent); }
```

- Rows line up across the two sides: the same number of points, in the same order, so the eye compares across.
- The side being argued for takes the accent, and the other stays neutral. Don't use red and green unless they are the brand's.
- Reveal one side whole and then the other, or row by row across both, following the speech.

## Stack or list

Items in reading order down a column. The plainest layout and often the right one.

```css
#list { position: absolute; display: flex; flex-direction: column; gap: 20px; }
.item { display: flex; align-items: center; gap: 20px; font-size: 44px; font-weight: 600; }
.item i { flex: none; width: 16px; height: 16px; border-radius: 50%; background: var(--accent); }
```

Beside the speaker, place the column in `kit.free(FACE, { ...FRAME, body: true })[side]`. Number the items when order matters, and use a dot or a tick when it doesn't.

## Hub and spokes

One thing in the middle, others around it: a product and its integrations, a topic and its aspects.

```js
const centre = { x: 960, y: 560 };
const radius = { x: 620, y: 330 };

const places = ITEMS.map((_, index) => {
  const angle = -Math.PI / 2 + (index * 2 * Math.PI) / ITEMS.length;

  return { x: centre.x + radius.x * Math.cos(angle), y: centre.y + radius.y * Math.sin(angle) };
});
```

An ellipse wider than it is tall fits a landscape frame. Draw each spoke as an SVG line from the hub's edge to the item's edge, and reveal hub, then spoke and item together, one by one.

## Timeline

Events along a line, left to right.

```css
#track { position: absolute; left: var(--safe); right: var(--safe); top: 56%; height: 6px; background: color-mix(in srgb, var(--ink) 30%, transparent); transform-origin: left center; }
.event { position: absolute; top: 56%; transform: translate(-50%, -50%); }
```

Place each event at `left: safe + fraction * (width - 2 * safe)`. Put labels alternately above and below when they are close together. Grow the track with `scaleX` and pop each event as the line reaches it.

## Parts of a whole

- **Stacked bar**: one horizontal bar split into segments by share, each segment a flex item with `flex-grow` equal to its value. Clearer than a pie for more than three parts.
- **Ring**: SVG circles with `stroke-dasharray`, one per part, each rotated to start where the last ended. `references/charts.md` has it.
- **Nested boxes**: a large rounded box containing smaller ones, for things that contain other things.

## Fitting text into shapes

```js
kit.layout(() => {
  const size = Math.min(...titles.map((title) => kit.fit(title, { maxWidth: title.parentElement.clientWidth - 68, min: 28, max: 56 })));

  titles.forEach((title) => (title.style.fontSize = `${size}px`));
});
```

Give the titles `white-space: nowrap` while fitting. When one item is far longer than the rest, let that one wrap to two lines rather than shrinking them all.
