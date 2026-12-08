# SVG for diagrams

HTML and flexbox lay out boxes and text well. SVG draws what joins them: lines, arrows, curves, rings.

## One SVG over the layout

Lay the nodes out in HTML, then put one SVG over the whole frame for the edges, in the same pixel coordinates.

```html
<svg id="edges" width="1920" height="1080" viewBox="0 0 1920 1080" style="position: absolute; inset: 0; overflow: visible"></svg>
```

```css
#edges path { fill: none; stroke: var(--accent); stroke-width: 5; stroke-linecap: round; stroke-linejoin: round; }
```

Find where each node is with `kit.box(element)`, which returns `{ left, top, right, bottom, width, height, cx, cy }` in the page's pixels. It ignores transforms, so it gives the node's resting place even while an entrance has it scaled down or moved. Set the paths' `d` inside `kit.layout`, because the fonts change the sizes when they load.

```js
kit.layout(() => {
  edges.forEach((edge, index) => edge.setAttribute("d", straight(kit.box(nodes[index]), kit.box(nodes[index + 1]))));
});
```

Because `kit.box` ignores transforms, place the things it measures with `left`, `top` or flexbox rather than a CSS `translate`.

## Edges

Leave a gap between a node's edge and the line's end, 12 to 20 px, so lines don't touch boxes.

```js
const GAP = 16;

const straight = (from, to) => `M ${from.right + GAP} ${from.cy} L ${to.left - GAP} ${to.cy}`;

const curved = (from, to) => {
  const startX = from.right + GAP;
  const endX = to.left - GAP;
  const bend = (endX - startX) / 2;

  return `M ${startX} ${from.cy} C ${startX + bend} ${from.cy}, ${endX - bend} ${to.cy}, ${endX} ${to.cy}`;
};

const elbow = (from, to) => `M ${from.cx} ${from.bottom + GAP} V ${(from.bottom + to.top) / 2} H ${to.cx} V ${to.top - GAP}`;
```

- Straight for nodes in a row, curved for nodes at different heights, elbows for trees and org charts.
- `d3.linkHorizontal()` and `d3.linkVertical()` generate the same curves from `{ source: [x, y], target: [x, y] }`.

## Arrowheads

SVG markers don't draw on with the stroke, so draw the head as part of the path or as a second path that pops when the line arrives.

```js
const head = (x, y, size = 16) => `M ${x - size} ${y - size * 0.75} L ${x} ${y} L ${x - size} ${y + size * 0.75}`;
```

```js
kit.draw(tl, line, { at, duration: 0.4 });
kit.draw(tl, arrowHead, { at: at + 0.3, duration: 0.15 });
```

The flow starter puts line and head in one path (`M 16 20 H 92 M 76 6 L 94 20 L 76 34`), which draws in one stroke.

## Drawing on

`kit.draw(tl, paths, { at, duration, stagger })` sets up and animates the stroke. For control over where drawing starts, such as from the middle outwards, use `DrawSVGPlugin`:

```js
tl.fromTo(path, { drawSVG: "50% 50%" }, { drawSVG: "0% 100%", duration: 0.6, ease: "power2.inOut" }, at);
```

A filled shape doesn't draw on. Reveal fills with `scale`, `clipPath` or opacity, or draw its outline first and fade the fill in behind.

## Rings and arcs

A circle's stroke, drawn part of the way round to show a share. `kit.draw` takes the share as `amount`.

```html
<svg viewBox="0 0 200 200" width="360" height="360">
  <circle cx="100" cy="100" r="80" fill="none" stroke="color-mix(in srgb, var(--ink) 20%, transparent)" stroke-width="18" />
  <circle id="share" cx="100" cy="100" r="80" fill="none" stroke="var(--accent)" stroke-width="18" stroke-linecap="round" transform="rotate(-90 100 100)" />
</svg>
```

```js
kit.draw(tl, "#share", { at, duration: 1.2, amount: 0.68, ease: "power3.out" });
```

The rotation starts the stroke at twelve o'clock. Don't hide a round-capped stroke with a zero-length dash: the cap still paints a dot.

## Hand-drawn

Rough.js draws sketchy rectangles, circles, lines and paths into an SVG. It suits friendly, explanatory videos and looks wrong in corporate ones.

```html
<script src="studio/rough/rough.js"></script>
```

```js
const drawing = document.querySelector("#drawing");
const sketch = rough.svg(drawing);
const shape = sketch.rectangle(40, 40, 420, 220, { stroke: kit.token("ink"), strokeWidth: 4, roughness: 1.6, bowing: 1.2, seed: 11 });

drawing.append(shape);
kit.draw(tl, shape.querySelectorAll("path"), { at, duration: 0.7, stagger: 0.05 });
```

- Rough.js needs real colour values: `kit.token("accent")`.
- Give each shape its own `seed`, or they all wobble the same way.
- `fill` with `fillStyle: "hachure"` shades with pen strokes. `fillStyle: "solid"` gives a flat fill with a wobbly edge.

## Icons

There is no icon library and no network. Draw simple icons as SVG paths on a 24-unit grid with the diagram's stroke width: a tick (`M 5 12 L 10 17 L 19 7`), a cross (`M 6 6 L 18 18 M 18 6 L 6 18`), an arrow (`M 4 12 H 20 M 14 6 L 20 12 L 14 18`), a plus (`M 12 5 V 19 M 5 12 H 19`). A diagram needs few icons, and a plain dot or number often does better.

Emoji render from the system's colour emoji font, which ignores the palette. Leave them out unless the requester uses them.
