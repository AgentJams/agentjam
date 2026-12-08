# Emphasis

Ways to mark the word or number that matters. Use one per shot.

## Highlighter band

A band of colour sweeps in behind a phrase, like a marker. It follows the text across line breaks.

```css
.marked {
  background-image: linear-gradient(var(--accent), var(--accent));
  background-repeat: no-repeat;
  background-position: 0 88%;
  background-size: 0% 38%;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}
```

```js
tl.fromTo(".marked", { backgroundSize: "0% 38%" }, { backgroundSize: "100% 38%", duration: 0.5, ease: "power3.out" }, at);
```

A band 30 to 40% tall sits under the words like an underline. At 90% it becomes a block behind them, and the text on it must contrast with the accent.

## Colour sweep

A colour runs through the letters themselves, for a title that changes colour or flashes the accent. Lay a copy of the text in the new colour over the original, and wipe the copy on.

```html
<h1 class="swept">AgentJam<span class="sweep" aria-hidden="true">AgentJam</span></h1>
```

```css
.swept { position: relative; }
.sweep { position: absolute; inset: 0; padding: 0.3em 0.1em; margin: -0.3em -0.1em; color: var(--accent); }
```

```js
tl.fromTo(".sweep", { clipPath: "inset(0% 100% 0% 0%)" }, { clipPath: "inset(0% 0% 0% 0%)", duration: 0.6, ease: "power2.inOut" }, at);
tl.to(".sweep", { clipPath: "inset(0% 0% 0% 100%)", duration: 0.6, ease: "power2.inOut" }, at + 1.2);                                 // on across and away, for a flash
```

- Keep the padding and its equal negative margin. `clip-path`, `mask-image` and `background-clip: text` all stop at the element's own box, and at a display `line-height` the tails of g, j, p, q and y hang below that box. Without the padding the tails keep the old colour, and `vid check` reports the letters as cut.
- Stop after the first tween to leave the title in the new colour.
- For a soft edge, give the copy `mask-image: linear-gradient(90deg, #000 calc(var(--edge) - 10%), transparent var(--edge))` in place of the `clipPath`, and tween `"--edge"` from `"0%"` to `"110%"`.
- A word inside a line takes `display: inline-block` on `.swept`. `kit.splitWords` works on plain text, so sweep a title that isn't split, or give each word its own copy.

## Underline drawn on

A stroke drawn under a word, straight or hand-drawn. Put an SVG under the word and draw its path.

```html
<span class="underlined">faster<svg viewBox="0 0 200 20" preserveAspectRatio="none"><path d="M 4 12 C 50 4, 150 18, 196 8" /></svg></span>
```

```css
.underlined { position: relative; display: inline-block; }
.underlined svg { position: absolute; left: 0; bottom: -0.18em; width: 100%; height: 0.3em; overflow: visible; }
.underlined path { fill: none; stroke: var(--accent); stroke-width: 6; stroke-linecap: round; vector-effect: non-scaling-stroke; }
```

```js
kit.draw(tl, ".underlined path", { at, duration: 0.45 });
```

## Circle around a word

The same idea with an ellipse that overshoots its start, as a pen would.

```html
<svg class="ring" viewBox="0 0 300 120" preserveAspectRatio="none"><path d="M 150 8 C 260 4, 296 40, 290 66 C 282 108, 60 122, 14 78 C -14 40, 80 2, 176 12" /></svg>
```

Place the SVG over the word with `position: absolute` and a few pixels of overhang on each side, and draw it with `kit.draw`.

## Colour on its word

The word changes to the accent at the moment it is said. It is the lightest emphasis and works inside any reveal.

```js
tl.set(word, { color: kit.token("accent") }, kit.spoken(WORDS, "faster")?.start ?? at);
```

## Scale beat

A single small pulse as the word is said. Keep it under 10% and never repeat it.

```js
tl.fromTo(word, { scale: 1 }, { scale: 1.08, duration: 0.16, ease: "power2.out", yoyo: true, repeat: 1 }, at);
```

## A number counting up

Numbers earn attention by moving. Count for 1.2 to 1.6 s, land on the exact figure as the speaker says it, and hold.

```html
<div class="stat"><span id="number"></span><span class="unit">%</span></div>
```

```css
#number { font-family: var(--font-display); font-variant-numeric: tabular-nums; }
```

```js
const said = kit.spoken(WORDS, "sixty eight")?.end ?? 2;

kit.countUp(tl, document.querySelector("#number"), { to: 68, at: Math.max(0, said - 1.2), duration: 1.2 });
```

- The transcript may write the number as digits or as words. Look at `WORDS` and search for what it has.
- Format with the same separators and decimals the speaker uses: `format: (value) => value.toFixed(1)`, or `Math.round(value).toLocaleString("en-US")`.
- A label under the number says what it measures, in the body font at about a quarter of the number's size.
- Start the count so it ends on the word. A count that ends late makes the speaker seem early.
