# kit.js

Loaded by every starter with `<script src="kit.js"></script>`, after GSAP. Everything is on `window.kit`. All times are seconds of the shot, and all sizes are the page's pixels.

## Timing to words

### `kit.spoken(WORDS, phrase, after = 0)`

Finds the first place a phrase is said at or after `after`, ignoring case and punctuation. Returns `{ start, end, index }` or `null`.

```js
const hit = kit.spoken(WORDS, "three examples");
const at = hit ? hit.start : 0.6;
```

Always handle `null`: the transcript may spell a word differently from the brief ("3" for "three", "we'll" for "we will"). Check `WORDS` for the spelling it uses.

### `kit.landings(WORDS, texts, { from = 0, stagger = 0.09, lead = 0.04 })`

Returns one time per text, in order. A text that is said after the previous one lands on its word, `lead` seconds early. A text that isn't said lands `stagger` seconds after the one before. Times never go backwards, so the pieces always arrive in reading order.

```js
const lands = kit.landings(WORDS, ["Faster", "Cheaper", "Simpler"], { from: 0.4, stagger: 0.25 });
```

Use it for a title's words, a list's items and a diagram's nodes. When the on-screen words differ from the spoken ones, pass the spoken phrases to `landings` and show different text.

## Type

### `kit.splitWords(element, { mask = true })`

Replaces the element's text with one wrapper per word, each holding an inner span, and returns the inner spans. With `mask`, each wrapper clips its word, so an inner span moved to `yPercent: 110` is hidden and rises into view. Pass `mask: false` for effects that must spill outside the word's box, such as blur.

```js
const words = kit.splitWords(document.querySelector("#title"));

words.forEach((word, index) => tl.fromTo(word, { yPercent: 115 }, { yPercent: 0, duration: 0.55, ease: "expo.out" }, lands[index]));
```

Split after fitting. Keep markup out of the text you split: it works on plain text.

### `kit.fit(element, { maxWidth, maxHeight, min = 24, max = 400 })`

Sets the element's `font-size` to the largest value at which its text fits, and returns it. Give the element `white-space: nowrap` to fit one line, or a fixed width to fit wrapped text within `maxHeight`. It fits again by itself when the fonts finish loading, since text measured in a fallback font has the wrong width.

```js
kit.fit(title, { maxWidth: 1500, maxHeight: 300, min: 80, max: 420 });
```

### `kit.layout(arrange)`

Runs `arrange` now and once more when the fonts have loaded. Use it when a layout depends on measured text beyond a single `fit`: several items that must share one font size, or one element placed against another's edge.

```js
kit.layout(() => {
  const size = Math.min(...labels.map((label, index) => kit.fit(label, { maxWidth: slots[index].w, max: 46 })));

  labels.forEach((label) => (label.style.fontSize = `${size}px`));
});
```

`arrange` may run twice, so it sets sizes and positions. It doesn't create elements or tweens.

### `kit.box(element, within)`

Returns where an element is laid out, as `{ left, top, right, bottom, width, height, cx, cy }` in pixels from the page's corner (or from `within`, a positioned ancestor). Transforms are ignored, GSAP's and CSS's alike, so the answer is the element's resting place whatever the timeline is doing. Use it to draw a connector to an element, or to place one thing against another.

```js
const from = kit.box(nodes[0]);
const to = kit.box(nodes[1]);

edge.setAttribute("d", `M ${from.right + 16} ${from.cy} L ${to.left - 16} ${to.cy}`);
```

`getBoundingClientRect()` includes transforms, so it reports a node mid-entrance as smaller or elsewhere. Place what you measure with `left`, `top` or flexbox, not a CSS `translate`, which `kit.box` can't see.

### `kit.token(name)`

Returns a token's value as the browser resolved it: `kit.token("accent")` gives `"#ee8148"`. In CSS write `var(--accent)`. Use `kit.token` where a real value is needed: a colour GSAP tweens to, or one handed to D3, Rough.js or a canvas.

## Room around the speaker

### `kit.free(FACE, { width, height, safe = 96, gap = 80, body = false })`

Returns `{ left, right, above, wider }`: the areas of the frame to the left of the face, to its right, and above it, each as `{ x, y, w, h }`, inside the `safe` margin and `gap` pixels clear of the face. `wider` is `"left"` or `"right"`.

`FACE` is the face only. Pass `body: true` for anything that reaches below the chin, such as a tall panel: it keeps clear of where the shoulders are likely to be. `vid matte <id>` prints the speaker's real outline if you need it exactly.

```js
const room = kit.free(FACE, { width: 1920, height: 1080, body: true });
const area = room[room.wider];
```

With `FACE` null, it returns the left and right halves of the frame.

### `kit.slots(count, FACE, { width, height, safe, gap, top, bottom, minWidth = 260 })`

Places `count` items in columns beside the speaker, sharing them between the sides in proportion to the room, evenly spaced between `top` and `bottom`. Rows beside the head sit close to it and rows below the chin move out past the shoulders. Returns one `{ x, y, w, side }` per item: its left edge, vertical centre, the width it may take, and `"left"` or `"right"`, down the left side and then down the right.

```js
const slots = kit.slots(6, FACE, { width: 1920, height: 1080, top: 170, bottom: 910 });
```

Right-align items on the left side and left-align items on the right, so both columns hug the speaker.

## Drawing and counting

### `kit.draw(tl, paths, { at = 0, duration = 0.6, stagger = 0.12, amount = 1, ease = "power2.inOut" })`

Draws stroked SVG shapes on as if by a pen, each hidden until its turn. `paths` is a selector, an element or an array. Works on `path`, `line`, `polyline`, `circle` and `rect` that have a stroke. Give strokes `stroke-linecap: round`. `amount` draws part of each line: 0.68 stops a ring at 68%.

### `kit.countUp(tl, element, { from = 0, to, at = 0, duration = 1.2, format, ease = "power3.out" })`

Counts the element's text from `from` to `to`. `format` turns the current value into text; the default rounds to a whole number.

```js
kit.countUp(tl, number, { to: 68, at: 1.2, format: (value) => `${Math.round(value)}%` });
```

Give the element `font-variant-numeric: tabular-nums` so the digits don't jitter as they change.

## Repeatable randomness

### `kit.seeded(seed)`

Returns a function that gives the next number from 0 up to 1, the same sequence on every load.

```js
const random = kit.seeded(7);
const jitter = () => (random() - 0.5) * 40;
```
