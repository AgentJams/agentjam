# Charts and numbers

A chart in a video makes one point. Decide the sentence it proves, show only the data that proves it, and say the point in the heading.

## Before drawing

- **Use the speaker's numbers**, exactly. Never round a figure differently from how it is said, and never invent data to fill a chart.
- **One highlight.** The bar, point or segment the speaker is talking about takes the accent, and the rest take a tint of the ink.
- **Few marks.** Three to six bars, one or two lines. A table of twelve values is a document, not a shot.
- **Label directly.** Put values on the bars and names under them. No legends, no gridlines, and no axes unless the scale itself is the point.
- **Start bars at zero.** A truncated axis exaggerates.

## One big number

Often the best chart. A figure in the display font at 200 to 400 px, a unit beside it at half the size, and one line under it saying what it measures.

```html
<div class="stat">
  <div class="figure"><span id="number"></span><span class="unit">%</span></div>
  <p class="caption">of teams ship weekly</p>
</div>
```

```js
kit.countUp(tl, document.querySelector("#number"), { to: 68, at, duration: 1.2 });
```

Count up so it lands as the speaker says the figure (see `kinetic-type/references/emphasis.md`).

## Bars

`starters/bars.html` builds columns from a `DATA` array. Each bar's height is a share of the tallest, set in CSS, and the animation scales it from its baseline:

```css
.bar { transform-origin: center bottom; }
```

```js
tl.fromTo(bar, { scaleY: 0 }, { scaleY: 1, duration: 0.8, ease: "power3.out" }, at);
kit.countUp(tl, value, { to: amount, at, duration: 0.8 });
```

- Stagger bars 0.06 to 0.08 s apart when they arrive as a set, or land each on its spoken word.
- Horizontal bars suit long names: the name on the left, the bar growing right with `scaleX` and `transform-origin: left center`.
- Round only the bar's free end.
- Leave the tallest bar some headroom, about 60 to 70% of the chart's height, so its value fits above it.

## Lines

Compute the path with D3, draw it with `kit.draw`.

```html
<script src="studio/d3/d3.min.js"></script>
```

```js
const x = d3.scaleLinear().domain([0, POINTS.length - 1]).range([0, WIDTH]);
const y = d3.scaleLinear().domain([0, d3.max(POINTS)]).range([HEIGHT, 0]);
const line = d3.line().x((_, index) => x(index)).y((value) => y(value)).curve(d3.curveMonotoneX);

path.setAttribute("d", line(POINTS));
kit.draw(tl, path, { at, duration: 1.1, ease: "power2.inOut" });
```

- A dot at the line's end, popping as the line arrives, with the final value beside it.
- To move a dot along the line as it draws, use `MotionPathPlugin` with the same duration and ease.
- An area under the line: a second path from `d3.area()`, filled with a tint of the accent, revealed with a `clipPath` wipe from the left in step with the line.

## Shares

- **Ring** for one share of a whole: see `svg.md`. Put the figure in the ring's centre.
- **Stacked bar** for several shares: flex items whose `flex-grow` is their value, revealed with a `clipPath` wipe from the left.
- **Dots** for "N out of M": a grid of M dots with N in the accent, lit one by one. Good for small counts such as 3 in 10.

## Before and after

Two figures with an arrow between them, the second in the accent, and the difference stated ("2.4 times faster"). Count the first up, pause, then the second.

## Timing

- The chart's frame (panel, heading, axis names) arrives first, then the data, then the highlight.
- Count and grow together: a value finishes counting as its bar finishes growing.
- Hold the finished chart for at least two seconds. Numbers take longer to read than words.
